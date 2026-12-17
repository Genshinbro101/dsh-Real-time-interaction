/**
 * qq-wake-bridge —— 把「本机哨兵发现的新消息」送进 DSH 会话，而不用模型空转轮询。
 *
 * 工作原理（三句话）：
 *   1. 宿主原生定时器（不是模型）每 2 秒看一眼唤醒文件；
 *   2. 内容有新变化 → 通过 ctx.sessionController.prompt(mode:'steer') 直接插一句话给会话，
 *      像用户主动发消息一样，**不走 schedule 队列**（队列会堆积）；
 *   3. 没有变化 → 什么都不做，**零 token**。
 *
 * 唤醒文件由 F:\DsWorkSpace\qq-plugin\scripts\qq-sentinel.ps1 写入，
 * 结构形如：{ at, reason, changed:[{chat,time,preview}], digest }
 */
import { existsSync, readFileSync, renameSync, writeFileSync, unlinkSync, statSync, appendFileSync, readdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, dirname } from 'node:path'
import { homedir, networkInterfaces } from 'node:os'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'

export const name = 'webchat-bridge'
export const inject = ['timer', 'agents', 'sessionController']

const DEFAULTS = {
  wakePath: 'F:\\DsWorkSpace\\.qq-state\\chat-wake.json',
  dropPath: 'F:\\DsWorkSpace\\.qq-state\\webchat-wake-dropped.log',   // 被白名单挡掉的唤醒记这里
  intervalMs: 2000,
  sessionId: '',
  title: '网页聊天新消息',
  maxAgeMs: 1000 * 60 * 10,
  spawnSentinel: false,
  sentinelScript: 'F:\\DsWorkSpace\\qq-plugin\\scripts\\qq-sentinel.ps1',
  sentinelIntervalSec: 3,
  // 心跳自愈：快照超过这么久没更新就认定哨兵假死，杀掉重建
  sentinelStaleMs: 6 * 60 * 1000,
  sentinelCheckMs: 2 * 60 * 1000,
  fallbackEnabled: true,
  fallbackMs: 1000 * 60 * 60 * 2,
  // 'steer' = 当作"用户插话"直接送进当前任务，不排队；'queue' = 排队（旧行为，会堆积）
  promptMode: 'steer',
  // 只投递 reason === 'proactive-due' 的「主动搭话」唤醒，忽略普通新消息唤醒。
  // 主人忙的时候要的就是这个：别自动接话，但可以按规则主动找朋友。
  proactiveOnly: false,
  // 白名单：这些会话的真实新消息即使开了 proactiveOnly 也要投递（其余照样丢弃）。
  // 空数组 = 不启用白名单，完全按 proactiveOnly 走。
  deliverChats: [],
  // —— B站日报转发（2026-11-06）——
  // 值完班把日报发到 QQ；QQ 没开就落回会话里。取代不稳定的 B站私信。
  biliRelay: false,
  biliHome: 'C:\\Users\\14551\\.dsh\\bili-duty',
  biliRelayChat: '纯水泡泡橘',
  biliRelayIntervalMs: 60000,
  // —— 语音唤醒中继（2026-11-15）——
  // dsh-voice-wake 建的会话在 profile 工作区，本会话在 F:\DsWorkSpace，跨工作区投不进来。
  // 所以：外部脚本盯 voice-wake 的 run.log，把识别出的文字写进 voiceWakePath，
  // 这里再 steer 进当前会话——等于把「转录」接回来。
  voiceRelay: false,
  voiceWakePath: 'F:\\DsWorkSpace\\.qq-state\\voice-wake.json',
  voiceRelayIntervalMs: 4000,
  qqCtl: 'F:\\DsWorkSpace\\qq-plugin\\scripts\\qq-ctl.ps1',
  costScript: 'F:\\DsWorkSpace\\tools\\cost-stat.ps1',
  // —— 定时清理：别让 .consumed-* / 临时文件把磁盘堆爆 ——
  gcEnabled: true,
  gcMaxFiles: 50,                                 // 同一类积压超过这个数就清
  gcMaxAgeMs: 24 * 60 * 60 * 1000,                // 或者超过 24 小时就清
  gcIntervalMs: 30 * 60 * 1000,                   // 每 30 分钟扫一次
  gcKeepRecent: 5,                                // 最近 5 个留着，方便排查
  // —— 群聊巡读（2026-11-23）：群在后台时哨兵读不到气泡，
  //    这里定时切过去读一段、切回来，命中「鲲鲲」就写唤醒文件。
  groupWatch: [],
  groupWatchIntervalMs: 90 * 1000,
  // —— B站回复扫描：定时看有没有人回复我的评论 ——
  // 2026-11-09 改成哨兵式：默认 3 分钟一轮（原来 30 分钟，太钝）
  replyWatch: false,
  replyWatchIntervalMs: 3 * 60 * 1000,            // 每 3 分钟一轮
  replyWatchMaxBv: 5,                             // 单轮最多扫几个稿件（控制请求量）
  replyWatchScript: 'F:\\DsWorkSpace\\tools\\bili-reply-watch.py',
  // 同一轮里顺带拉「@我的」（2026-11-09 接入，方案 A：共用 3 分钟节拍）
  mentionWatch: false,
  mentionScript: 'F:\\DsWorkSpace\\tools\\bili-mentions.py',
  mentionRepeatMs: 24 * 60 * 60 * 1000,           // 同一层里 24 小时内不重复提示
  // —— QQ 图片：UIA 读不到图，但文件会落在磁盘上，这里自动抓出来转 PNG ——
  qqImageWatch: false,
  qqImageScript: 'F:\\DsWorkSpace\\tools\\qq-grab-images.py',
  qqImageOutDir: 'F:\\DsWorkSpace\\.qq-state\\qq-images',
  qqImagePython: 'C:\\Users\\14551\\.dsh\\bili-duty\\.venv\\Scripts\\python.exe',
  replyWatchPython: 'C:\\Users\\14551\\.dsh\\bili-duty\\.venv\\Scripts\\python.exe',
  // —— 网页触碰中继（2026-12-14）——
  //   页面每点一下模型就 POST /__touch，serve.py 追加进 touches.jsonl（带 ts）。
  //   同一部位在一个时间窗里被连续戳了很多次 → steer 一句给会话，让模型自己想该说什么；
  //   模型再用 POST /__say 把话写回气泡。平时次数不够时只读文件尾，零 token。
  touchRelay: true,
  touchRelayIntervalMs: 2500,
  touchWarmCount: 5,          // 同一个部位在窗口内被戳到这么多次就投一次会话
  touchWarmWindowMs: 15000,   // 计数窗口（毫秒）
  touchCooldownMs: 60000,     // 同一部位投过一次后冷却多久
  touchMode: 'default',       // 触碰中继：default（5次一触发）/ realtime（1次一触发）/ off（关闭）
}

function digestOf(text) {
  return createHash('sha1').update(text, 'utf8').digest('hex')
}

function buildPrompt(payload, fallback) {
  const rows = Array.isArray(payload?.changed) ? payload.changed : []
  // 优先用 lastLeftText：那是"对方最后说的话"。
  // preview 有时候是自己刚发出去的那句（网页端尤其如此），显示出来会误以为对方说了新话。
  const detail = rows
    .map((r) => `- ${r.chat}：${r.lastLeftText || r.preview || '(无预览)'}（${r.time || '?'}）`)
    .join('\n')
  return [
    '【网页聊天有新消息】主人在网页聊天窗里说话了。',
    detail || '- 没有变化明细。',
    '',
    '直接回应他就行，不用先问我。',
    '回复请用 POST /__say 写回网页目录的 chat.json（页面同源 /__say），前端会自动显示。',
    '（这条来自 webchat-bridge，和 QQ 那套完全独立。）',
  ].join('\n')
}

function buildProactivePrompt(payload) {
  const rows = Array.isArray(payload?.changed) ? payload.changed : []
  const detail = rows.map((r) => `- ${r.chat}：${r.preview || '（未知空闲时长）'}`).join('\n')
  return [
    '【主动搭话】按主人定的规则，下面这些人超过 24 小时没来找我，现在在允许时段：',
    detail || '- （明细缺失）',
    '',
    '要求：',
    '1) 先看一眼上下文再开口（qq_read_messages，或 powershell qq-ctl.ps1 -Action read -Chat <名字> -Count 6），别接不上话；',
    '2) 用 qq_send_message 给这个人发 1 条自然的问候：鲲鲲的语气，口语、活泼、有具体内容，别只发“在吗”；',
    '3) 不要提这条提示、不要提自动化 / 系统 / 助手，就当是自己想他了；',
    '4) 群聊不在范围内，别去群里说话；名单外的人不要额外发；',
    '5) 同一个人 3 天内只主动一次；发送失败就如实报告，最多重试 1 次。',
  ].join('\n')
}

export function apply(ctx, config = {}) {
  const opts = { ...DEFAULTS, ...config }
  // 公开版：默认状态目录放在插件自己目录下（webchat-sentinel.ps1 也用 .qq-state），
  //   哨兵脚本默认用插件自带的这份；可用 config.* 或环境变量覆盖。
  const __pd = dirname(fileURLToPath(import.meta.url))
  try {
    if (!config || !config.wakePath) opts.wakePath = join(__pd, '.qq-state', 'chat-wake.json')
    if (!config || !config.dropPath) opts.dropPath = join(__pd, '.qq-state', 'webchat-wake-dropped.log')
    if (!config || !config.sentinelScript) {
      const __s = join(__pd, 'webchat-sentinel.ps1')
      if (existsSync(__s)) opts.sentinelScript = __s
    }
    if (!config || config.spawnSentinel === undefined) opts.spawnSentinel = true
  } catch { /* 忽略 */ }

  // —— 路径解析：读哨兵写下的 webchat-paths.json，只读一次，不扫描 ——
  //   哨兵第一次运行时会推导好路径并落盘；这里直接复用它的结果。
  //   读不到就退回老行为（用配置里的 wakePath），不影响已有环境。
  const pluginDir = dirname(fileURLToPath(import.meta.url))
  const PATHS_FILE = join(pluginDir, 'webchat-paths.json')
  let cachedStateDir = ''
  let cachedChatPath = ''
  try {
    if (existsSync(PATHS_FILE)) {
      const p = JSON.parse(readFileSync(PATHS_FILE, 'utf8'))
      if (p && typeof p.stateDir === 'string' && p.stateDir) cachedStateDir = p.stateDir
      if (p && typeof p.chatPath === 'string' && p.chatPath) cachedChatPath = p.chatPath
    }
  } catch { /* 文件坏了就当没有 */ }
  const wakePath = cachedStateDir ? join(cachedStateDir, 'chat-wake.json') : opts.wakePath

  // —— 设置页可改的配置（落在 wakePath 同目录，改完立即生效）——
  //   sessionMode: 'auto' 按活动时间自动挑 | 'manual' 用 sessionId
  //   persona:     投递时附加的说话风格要求（default = 不加）
  const CFG_PATH = join(dirname(wakePath), 'webchat-bridge.config.json')
  const cfg = {
    sessionMode: opts.sessionId ? 'manual' : 'auto',
    sessionId: opts.sessionId || '',
    persona: 'default',
    brand: '',          // 页面标题 / 加载页显示的名字（留空 = 不显示）
    webDir: '',         // 网页目录（serve.py 所在）；第一次探测到就写进配置，之后直接读
    lanAccess: false,   // 允许同一局域网的其它设备访问（默认只给本机）
    webPort: 0,         // 网页服务端口（0 = 用默认 8081；每人机器占用情况不同，可在设置里改）
    intervalMs: opts.intervalMs,
    promptMode: opts.promptMode,
    proactiveOnly: !!opts.proactiveOnly,
    touchRelay: opts.touchRelay,
    touchWarmCount: opts.touchWarmCount,
    touchWarmWindowMs: opts.touchWarmWindowMs,
    touchCooldownMs: opts.touchCooldownMs,
    touchMode: opts.touchMode || 'default',
  }
  try {
    if (existsSync(CFG_PATH)) Object.assign(cfg, JSON.parse(readFileSync(CFG_PATH, 'utf8')) || {})
  } catch { /* 配置坏了就用默认 */ }
  // 老配置文件没有 touchMode：按旧字段推回去，保持原行为
  if (cfg.touchMode !== 'default' && cfg.touchMode !== 'realtime' && cfg.touchMode !== 'off') {
    cfg.touchMode = cfg.touchRelay === false ? 'off' : (Number(cfg.touchWarmCount) <= 1 ? 'realtime' : 'default')
  }
  const saveCfg = (patch) => {
    if (patch && typeof patch === 'object') Object.assign(cfg, patch)
    try { writeFileSync(CFG_PATH, JSON.stringify(cfg, null, 2), 'utf8') } catch { /* 忽略 */ }
    // 顺手把人格写到页面目录，让 webavatar 的触碰反馈跟着换台词。
    //   位置由哨兵写下的 chatPath 推出来（chat.json 同目录）。
    try {
      if (cachedChatPath) {
        const pf = join(dirname(cachedChatPath), 'persona.json')
        writeFileSync(pf, JSON.stringify({ persona: cfg.persona || 'default', brand: cfg.brand || '', savedAt: new Date().toISOString() }, null, 2), 'utf8')
      }
    } catch { /* 页面目录不可写就算了，不影响其它功能 */ }
    return cfg
  }
  // 角色人格（就是触碰反馈那套的语气）。
  //   default = 不加任何约束，跟随会话/角色自己的设定。
  //   末尾的旧 id（formal / abstract）留着做兼容：老配置读进来不至于变成"没有这个人格"。
  const PERSONAS = {
    default: '',
    yandere: '\n\n【说话风格】病娇：语气黏人、占有欲强，会盯着你、问你在跟谁说话；吃醋时阴阳但不出格，不写血腥或伤害内容。',
    cute: '\n\n【说话风格】可爱：句尾偶尔带软语气词（呀/嘛/啦），语气轻；不要整段都在卖萌。',
    onee: '\n\n【说话风格】御姐：从容、语速稳、句子收敛，偶尔带一句调笑或照顾人的口吻，不撒娇。',
    tsundere: '\n\n【说话风格】傲娇：先否认再关心（"才、才不是担心你"），嘴硬但行动上会照顾；不要一直凶。',
    // 兼容旧的三种
    formal: '\n\n【说话风格】少用语气词，陈述句为主。',
    abstract: '\n\n【说话风格】口语化、放松，别写得像报告。',
  }
  const personaTail = () => PERSONAS[cfg.persona] || ''

  const statePath = join(dirname(wakePath), 'qq-wake-bridge.state.json')

  const logFile = join(dirname(wakePath), 'qq-bridge.log')
  const log = (msg) => {
    try { ctx.logger?.info?.(`[qq-wake-bridge] ${msg}`) } catch { /* 忽略 */ }
    try { appendFileSync(logFile, `${new Date().toISOString()} ${msg}\n`, 'utf8') } catch { /* 忽略 */ }
  }

  // 已投递过的内容指纹 + 上次投递时间（重启后仍然有效）
  let lastDigest = ''
  let lastDeliveryAt = 0
  try {
    if (existsSync(statePath)) {
      const saved = JSON.parse(readFileSync(statePath, 'utf8'))
      lastDigest = typeof saved?.digest === 'string' ? saved.digest : ''
      lastDeliveryAt = Number(saved?.lastDeliveryAt) || 0
    }
  } catch { /* 状态文件坏了就当没有 */ }
  if (!lastDeliveryAt) lastDeliveryAt = Date.now()

  let groupSeenMap = null
  const saveState = (digest, deliveredAt) => {
    try {
      writeFileSync(statePath, JSON.stringify({
        digest,
        at: new Date().toISOString(),
        lastDeliveryAt: deliveredAt ?? lastDeliveryAt,
        groupSeen: groupSeenMap ? Object.fromEntries(groupSeenMap) : {},
      }), 'utf8')
    } catch { /* 忽略 */ }
  }

  // 选目标会话：配了 sessionId 就钉死；否则自动挑「当前真正在活动的那个」。
  //   ★ 不能用 roots[roots.length - 1]：那只是注册顺序。
  //     新开一个空会话会排到最后，消息就投进没人看的新会话里。
  //   判据（从强到弱）：
  //     1) agents.list() 里若带活动时间字段，直接比大小
  //     2) 退路：看会话存储文件的最后写入时间（projcache 里的 json）
  //        —— 当前会话只要在跑，这个文件就是秒级更新的
  // 会话存储目录：从当前用户主目录推导，不写死盘符/用户名。
  //   DSH_HOME 可用环境变量覆盖；没有就 <user home>/.dsh
  const PROJ_CACHE_DIR = join(
    process.env.DSH_HOME || join(homedir(), '.dsh'),
    'storages', 'session_projcache', 'sessions',
  )
  const activityOf = (a) => {
    if (!a) return 0
    const cands = [a.lastActiveAt, a.lastActiveTs, a.updatedAt, a.updated, a.lastMessageAt, a.lastUsedAt, a.createdAt]
    for (const v of cands) {
      if (typeof v === 'number' && isFinite(v)) return v
      if (typeof v === 'string' && v) {
        const t = Date.parse(v)
        if (!isNaN(t)) return t
      }
    }
    return 0
  }
  const newestByStorage = (allowed) => {
    try {
      const files = readdirSync(PROJ_CACHE_DIR).filter((f) => f.startsWith('session-') && f.endsWith('.json'))
      let best = '', bestT = -1
      for (const f of files) {
        let st
        try { st = statSync(join(PROJ_CACHE_DIR, f)) } catch { continue }
        const id = f.replace(/\.json$/, '')
        if (allowed && allowed.size && !allowed.has(id)) continue
        if (st.mtimeMs > bestT) { bestT = st.mtimeMs; best = id }
      }
      return best
    } catch { return '' }
  }
  const resolveSession = () => {
    // 设置页里选「手动」就用钉死的那个；否则走下面的自动匹配
    if (cfg.sessionMode === 'manual' && cfg.sessionId) return cfg.sessionId
    let roots = []
    try { roots = ctx.agents.list() || [] } catch { roots = [] }
    if (!roots.length) return newestByStorage(null)
    // 1) 活动时间字段
    let best = null, bestT = -1
    for (const a of roots) {
      const t = activityOf(a)
      if (t > bestT) { bestT = t; best = a }
    }
    if (bestT > 0 && best && best.id) return best.id
    // 2) 存储文件时间（限制在已知会话里，避免投给不相干的）
    const allowed = new Set(roots.map((a) => a && a.id).filter(Boolean))
    const byFile = newestByStorage(allowed)
    if (byFile) return byFile
    return (best && best.id) ? best.id : ''
  }

  // —— 归档检测（2026-11-21 事故后加）——
  // 症状：钉死的目标会话被归档，唤醒照样「投递成功」，但目标会话里
  // turn/start 之后 34ms 就 turn/end{kind:'blocked'}，一次模型请求都没发——
  // ArchivedSessionGate 在 agent/pre-step 上把已归档会话拒了，投递侧却看不见。
  // 所以这里投递前先问 Registry：钉的会话还活着吗？死了就改投一个没归档的。
  const archivedSessionIds = () => {
    try {
      const ids = ctx.get('workspaceRegistry')?.archivedSessionIds
      return Array.isArray(ids) ? ids : []
    } catch { return [] }
  }

  const pickLiveSession = () => {
    const archived = new Set(archivedSessionIds())
    try {
      const roots = ctx.agents.list() || []
      const live = roots.filter((a) => a && a.id && !archived.has(a.id))
      if (live.length) return live[live.length - 1].id
    } catch { /* 忽略 */ }
    return ''
  }

  // 返回真正能跑起来的会话 id；目标被归档就改投，并把改投写进日志。
  const deliverableSession = (where) => {
    let candidate = ''
    try { candidate = resolveSession() } catch { candidate = '' }
    if (!candidate) return ''
    let archived = []
    try { archived = archivedSessionIds() } catch { archived = [] }
    if (!archived.includes(candidate)) return candidate
    const alt = pickLiveSession()
    if (alt) {
      log(`${where}：目标会话已归档 ${candidate}，改投 ${alt}`)
      return alt
    }
    log(`${where}：目标会话已归档 ${candidate}，且没有可改投的会话，这次丢弃`)
    return ''
  }

  // 启动时就把「钉了个已归档会话」喊出来，别等第一条消息才发现
  try {
    const pinned = opts.sessionId
    if (pinned && archivedSessionIds().includes(pinned)) {
      log(`注意：配置的目标会话已归档 ${pinned}，投递时会改投活着的会话`)
    }
  } catch { /* 忽略 */ }

  // —— QQ 图片抓取：UIA 读不到图，但文件在磁盘上，转成 PNG 后随唤醒一起给我 ——
  const grabImages = (done) => {
    if (!opts.qqImageWatch) { done([]); return }
    let child = null
    try {
      child = spawn(opts.qqImagePython, [
        opts.qqImageScript, '--since-min', '8', '--best', '--to-png', opts.qqImageOutDir, '--json',
      ], { windowsHide: true })
    } catch (e) {
      log('抓图启动失败：' + (e?.message || e))
      done([])
      return
    }
    let out = ''
    const timer = setTimeout(() => { try { child.kill() } catch { /* 忽略 */ } done([]) }, 25000)
    child.stdout.on('data', (d) => { out += String(d) })
    child.on('close', () => {
      clearTimeout(timer)
      let j = null
      try { j = JSON.parse(out.slice(out.indexOf('{'))) } catch { done([]); return }
      const pngs = (j?.converted || []).filter((c) => c && c.png && !c.error).map((c) => c.png)
      if (pngs.length) log(`抓到 ${pngs.length} 张新图`)
      done(pngs)
    })
    child.on('error', () => { clearTimeout(timer); done([]) })
  }

  let inflight = false

  const tick = async () => {
    if (inflight) return
    if (!existsSync(wakePath)) return

    let raw = ''
    let mtimeMs = 0
    try {
      const st = statSync(wakePath)
      mtimeMs = st.mtimeMs
      if (Date.now() - mtimeMs > opts.maxAgeMs) return   // 陈旧唤醒文件不处理
      raw = readFileSync(wakePath, 'utf8')
    } catch { return }
    if (!raw.trim()) return

    const digest = digestOf(raw)
    if (digest === lastDigest) return

    let payload = null
    try { payload = JSON.parse(raw) } catch { payload = null }

    // proactiveOnly：只放行「主动搭话」；但 deliverChats 里的会话不在此限。
    if (opts.proactiveOnly && payload?.reason !== 'proactive-due') {
      const allow = Array.isArray(opts.deliverChats) ? opts.deliverChats : []
      const changed = Array.isArray(payload?.changed) ? payload.changed : []
      const hit = changed.filter((c) => allow.includes(c?.chat))
      if (hit.length === 0) {
        // 被白名单挡掉也要留痕：以前是静默吞掉，出问题时根本看不出"醒过又被扔了"。
        log(`白名单外，丢弃唤醒：${changed.map((c) => c.chat).join(',') || '未知'}`)
        try {
          appendFileSync(opts.dropPath, JSON.stringify({
            at: new Date().toISOString(), chats: changed.map((c) => c.chat), changed,
          }) + '\n', 'utf8')
        } catch { /* 忽略 */ }
        lastDigest = digest
        saveState(digest, lastDeliveryAt)
        try { renameSync(wakePath, `${wakePath}.consumed-${Date.now()}`) } catch { /* 忽略 */ }
        return
      }
      // 只把白名单会话放进这次投递，别把群聊也捎上
      payload = { ...payload, changed: hit }
      log(`白名单命中，放行投递：${hit.map((c) => c.chat).join(',')}`)
    }

    const sessionId = deliverableSession('QQ 唤醒')
    if (!sessionId) {
      // 没有能跑的会话：先记下 digest 再吞掉，免得每 2 秒重复喊同一句；
      // 内容再变时会生成新 digest，下一拍照样会重新尝试。
      lastDigest = digest
      saveState(digest, lastDeliveryAt)
      try { renameSync(wakePath, `${wakePath}.consumed-${Date.now()}`) } catch { /* 忽略 */ }
      return
    }

    inflight = true
    let pendingImages = []
    try {
      pendingImages = await new Promise((res) => grabImages(res))
    } catch { pendingImages = [] }
    try {
      // 用 sessionController.prompt 的 steer 模式：像用户插一句话，不排队。
      // 旧的 schedule.create 是队列制，一拍没跑完下一拍又排上，会越堆越多。
      // 注意：第二个参数 signal 是必填的 AbortSignal，不传会在内部 throwIfAborted 处崩。
      const requestId = `qq-wake-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      const ac = new AbortController()
      await ctx.sessionController.prompt({
        requestId,
        sessionId,
        mode: opts.promptMode,           // 'steer' = 不排队；'queue' = 排队
        content: [{
          type: 'text',
          text: (payload?.reason === 'proactive-due' ? buildProactivePrompt(payload) : buildPrompt(payload, ''))
            + (pendingImages.length
              ? '\n\n【主人可能发来了图片】以下文件已从 QQ 缓存转成 PNG，用 read_image 打开就能看到：\n'
                + pendingImages.map((p) => '- ' + p).join('\n')
              : '')
            + personaTail(),   // 设置页里选的说话风格
        }],
      }, ac.signal)
      lastDigest = digest
      lastDeliveryAt = Date.now()
      saveState(digest, lastDeliveryAt)
      try {
        renameSync(wakePath, `${wakePath}.consumed-${Date.now()}`)
      } catch { /* 拿不到就算了，靠 digest 防重 */ }
      log(`已投递一次唤醒（${opts.promptMode}）：${payload?.changed?.map((c) => c.chat).join(',') || '未知'} → ${sessionId}`)
    } catch (error) {
      log(`投递失败：${error?.message || error}`)
    } finally {
      inflight = false
    }
  }

  // —— 低频保底巡检 ——
  // 哨兵只看得见"当前这一刻"，DSH 或哨兵停摆期间来的消息会被当成基线吞掉；
  // 这里每 fallbackMs 补一次，专门兜这个空档。平时只是一个时间比较，不唤醒模型。
  const fallbackTick = async () => {
    if (!opts.fallbackEnabled || inflight) return
    if (Date.now() - lastDeliveryAt < opts.fallbackMs) return
    const sessionId = deliverableSession('保底巡检')
    if (!sessionId) return
    inflight = true
    try {
      const requestId = `qq-fallback-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      const ac = new AbortController()
      await ctx.sessionController.prompt({
        requestId,
        sessionId,
        mode: opts.promptMode,
        content: [{
          type: 'text',
          text: [
            '【QQ 保底巡检】超过设定时长没有任何哨兵唤醒，跑一拍确认有没有漏消息：',
            '1) powershell -NoProfile -ExecutionPolicy Bypass -File F:\\DsWorkSpace\\qq-plugin\\scripts\\qq-tick.ps1',
            '2) 有 new=true 就正常处理；没有就什么都不做、不要发消息。',
          ].join('\n'),
        }],
      }, ac.signal)
      lastDeliveryAt = Date.now()
      saveState(lastDigest, lastDeliveryAt)
      log('已投递一次保底巡检')
    } catch (error) {
      log(`保底巡检投递失败：${error?.message || error}`)
    } finally {
      inflight = false
    }
  }

  // —— B站日报转发：值班轮写完报告 → 发 QQ；QQ 没开 → 落到会话里 ——
  const relayStatePath = join(dirname(wakePath), 'bili-relay.state.json')
  const runStatePath = join(dirname(wakePath), 'bili-relay.run.json')

  const readJsonQuiet = (p) => { try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return null } }
  const writeJsonSafe = (p, o) => { try { writeFileSync(p, JSON.stringify(o), 'utf8') } catch { /* 忽略 */ } }

  // 不起管道：spawn 时 stdio:'ignore'，结果用 Out-File 落盘再读，
  // 免得踩「沙箱里 spawn + pipe = EPERM」那道坎。
  const runPs = (command, done) => {
    try {
      const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', command], {
        windowsHide: true, stdio: 'ignore',
      })
      const timer = setTimeout(() => { try { child.kill() } catch { /* 忽略 */ } done(false) }, 180000)
      child.on('exit', () => { clearTimeout(timer); done(true) })
      child.on('error', () => { clearTimeout(timer); done(false) })
    } catch { done(false) }
  }

  const todayKey = () => {
    const d = new Date()
    const p2 = (n) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`
  }

  // 成本行：读账本算「今日累计 / 本轮大约」——纯本地，不花 token。
  // 用回调而不是 await：relayTick 本身不是 async。
  const withCostLine = (text, done) => {
    const tmp = join(dirname(wakePath), 'bili-relay.cost.txt')
    const cmd = `& '${opts.costScript}' -Json | Out-File -FilePath '${tmp}' -Encoding utf8`
    try {
      const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', cmd], {
        windowsHide: true, stdio: 'ignore',
      })
      const timer = setTimeout(() => { try { child.kill() } catch { /* 忽略 */ } done(text) }, 20000)
      child.on('exit', () => {
        clearTimeout(timer)
        let line = ''
        try {
          const j = JSON.parse(readFileSync(tmp, 'utf8'))
          const today = Number(j.todayCost) || 0
          const bal = Number(j.balance) || 0
          line = `\n\n---\n💸 今日累计 ¥${today.toFixed(2)} ｜ 余额 ¥${bal.toFixed(2)}`
        } catch { /* 读不到就不加 */ }
        done(text + line)
      })
      child.on('error', () => { clearTimeout(timer); done(text) })
    } catch { done(text) }
  }

  let relayBusy = false
  const relayTick = () => {
    if (!opts.biliRelay || relayBusy) return
    const logPath = join(opts.biliHome, 'duty.log')
    if (!existsSync(logPath)) return
    let tail = ''
    try { tail = readFileSync(logPath, 'utf8') } catch { return }
    // 只认「刷B站结束」这一行；取最后一次的整行做运行指纹
    const lines = tail.split('\n').filter((l) => l.includes('刷B站结束'))
    if (!lines.length) return
    const lastLine = lines[lines.length - 1].trim()
    const st = readJsonQuiet(relayStatePath) || {}
    if (st.lastRun === lastLine) return

    const reportPath = join(opts.biliHome, 'out', `${todayKey()}.md`)
    if (!existsSync(reportPath)) { writeJsonSafe(relayStatePath, { ...st, lastRun: lastLine }); return }

    let content = ''
    try { content = readFileSync(reportPath, 'utf8') } catch { return }
    const offset = Number(st.offset) || 0
    let chunk = content.length > offset ? content.slice(offset) : ''
    if (!chunk.trim()) {
      // 文件没长（这轮没写报告）→ 只更新指纹，不发空消息
      writeJsonSafe(relayStatePath, { lastRun: lastLine, offset: content.length })
      return
    }
    chunk = chunk.trim()


    relayBusy = true
    const outFile = join(dirname(wakePath), 'bili-relay.out.txt')
    const textFile = join(dirname(wakePath), 'bili-relay.msg.txt')
    try { writeFileSync(textFile, chunk, 'utf8') } catch { /* 忽略 */ }
    const statusTmp = join(dirname(wakePath), 'bili-relay.status.txt')
    runPs(`& '${opts.qqCtl}' -Action status | Out-File -FilePath '${statusTmp}' -Encoding utf8`, (ok) => {
      let qqUp = false
      try {
        const s = readFileSync(statusTmp, 'utf8')
        qqUp = s.includes('"ok":true')
      } catch { qqUp = false }

      const finish = (sent) => {
        writeJsonSafe(relayStatePath, { lastRun: lastLine, offset: content.length, at: new Date().toISOString(), sent })
        relayBusy = false
      }

      withCostLine(chunk, (finalText) => {
      try { writeFileSync(textFile, finalText, 'utf8') } catch { /* 忽略 */ }

      if (qqUp) {
        runPs(`& '${opts.qqCtl}' -Action sendtext -Chat '${opts.biliRelayChat}' -TextPath '${textFile}' | Out-File -FilePath '${outFile}' -Encoding utf8`, (done) => {
          let delivered = false
          try { delivered = readFileSync(outFile, 'utf8').includes('"delivered":true') } catch { /* 忽略 */ }
          if (delivered) {
            log('B站日报已转发到 QQ（' + chunk.length + ' 字）')
            finish('qq')
            return
          }
          // QQ 在但发送失败 → 退回到会话里
          deliverToSession(finalText, 'QQ 发送失败', finish)
        })
        return
      }

      deliverToSession(finalText, 'QQ 没开', finish)
      })
    })

    function deliverToSession(text, reason, finish) {
      const sessionId = deliverableSession('日报转发')
      if (!sessionId) { log('日报转发失败：' + reason + '，且没有可用会话'); finish('none'); return }
      const ac = new AbortController()
      const requestId = `bili-report-${Date.now()}`
      ctx.sessionController.prompt({
        requestId,
        sessionId,
        mode: 'steer',
        content: [{ type: 'text', text: `【B站日报】${reason}，按主人要求直接把报告放在这里：\n\n${text}` }],
      }, ac.signal).then(() => {
        log('B站日报已投递到会话（' + reason + '）')
        finish('session')
      }).catch((e) => {
        log('日报投递会话失败：' + (e?.message || e))
        finish('none')
      })
    }
  }

  ctx.effect(() => ctx.timer.interval(relayTick, opts.biliRelayIntervalMs))

  // —— 语音唤醒中继：读 voiceWakePath，把文字 steer 进当前会话 ——
  let voiceLastAt = 0
  const voiceTick = () => {
    if (!opts.voiceRelay) return
    let payload = null
    try {
      if (!existsSync(opts.voiceWakePath)) return
      payload = JSON.parse(readFileSync(opts.voiceWakePath, 'utf8'))
    } catch (e) {
      return
    }
    const at = Number(payload?.at) || 0
    const text = typeof payload?.text === 'string' ? payload.text.trim() : ''
    if (at <= voiceLastAt) return
    voiceLastAt = at
    if (text === '') return
    const sessionId = deliverableSession('语音中继')
    if (!sessionId) { log('语音中继：没有可用会话'); return }
    const ac = new AbortController()
    ctx.sessionController.prompt({
      requestId: `voice-wake-${at}`,
      sessionId,
      mode: 'steer',
      content: [{ type: 'text', text: `【语音唤醒】主人刚用语音说：${text}` }],
    }, ac.signal).then(() => {
      log(`语音中继已投递：${text.slice(0, 40)}`)
    }).catch((e) => {
      log('语音中继投递失败：' + (e?.message || e))
      voiceLastAt = 0
    })
  }
  if (opts.voiceRelay) {
    try {
      if (existsSync(opts.voiceWakePath)) {
        const seed = JSON.parse(readFileSync(opts.voiceWakePath, 'utf8'))
        voiceLastAt = Number(seed?.at) || 0
      }
    } catch { /* 忽略 */ }
    ctx.effect(() => ctx.timer.interval(voiceTick, opts.voiceRelayIntervalMs))
    log(`语音中继已启用，每 ${opts.voiceRelayIntervalMs}ms 检查 ${opts.voiceWakePath}`)
  }
  // —— 群聊巡读 ——
  const groupSeen = new Map()
  groupSeenMap = groupSeen
  try {
    if (existsSync(statePath)) {
      const st = JSON.parse(readFileSync(statePath, 'utf8'))
      if (st && st.groupSeen && typeof st.groupSeen === 'object') {
        for (const [k, v] of Object.entries(st.groupSeen)) groupSeen.set(k, v)
      }
    }
  } catch { /* 忽略 */ }
  const groupBusy = new Set()
  const scanGroup = (chat) => new Promise((resolve) => {
    if (groupBusy.has(chat)) { resolve(null); return }
    groupBusy.add(chat)
    let child = null
    try {
      child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', opts.qqCtl,
        '-Action', 'scan', '-Chat', chat, '-Count', '40'], { windowsHide: true })
    } catch (e) {
      groupBusy.delete(chat); log('群巡读启动失败：' + (e?.message || e)); resolve(null); return
    }
    let out = ''
    child.stdout.on('data', (d) => { out += String(d) })
    child.on('close', () => {
      groupBusy.delete(chat)
      let j = null
      try { j = JSON.parse(out.slice(out.indexOf('{'))) } catch { resolve(null); return }
      resolve(j)
    })
    child.on('error', () => { groupBusy.delete(chat); resolve(null) })
    setTimeout(() => { try { child.kill() } catch { /* 忽略 */ } }, 60 * 1000)
  })

  const groupTick = async () => {
    if (inflight) return
    const chats = Array.isArray(opts.groupWatch) ? opts.groupWatch : []
    for (const chat of chats) {
      const j = await scanGroup(chat)
      if (!j || !j.ok) continue
      const all = Array.isArray(j.messages) ? j.messages : []
      let hitIdx = -1
      for (let i = 0; i < all.length; i++) {
        if (typeof all[i] === 'string' && all[i].includes('鲲鲲')) hitIdx = i
      }
      if (hitIdx < 0) continue
      let last = all[hitIdx]
      // @ 是独立一段时，正文在它后面一条，拼起来才不会只投递「@鲲鲲」四个字
      if (/^@\s*鲲鲲/.test(last)) {
        const nxt = all[hitIdx + 1]
        if (typeof nxt === 'string' && nxt && !/^(LV|深度求索|能工智人)$/.test(nxt)) last = last + ' ' + nxt
      }
      const prevSeen = groupSeen.get(chat)
      log(`群巡读比对：prev=${JSON.stringify(prevSeen)} now=${JSON.stringify(last)}`)
      if (prevSeen === last) continue
      groupSeen.set(chat, last)
      try {
        const payload = {
          at: new Date().toISOString(),
          reason: 'chat-list-changed',
          changed: [{ chat, time: '', preview: last.slice(0, 60), lastLeftText: last, echo: false, count: 1 }],
          digest: 'grp|' + chat + '|' + digestOf(last),
        }
        writeFileSync(wakePath, JSON.stringify(payload), 'utf8')
        log(`群巡读命中「${chat}」：${last.slice(0, 40)}`)
      } catch (e) { log('群巡读写唤醒失败：' + (e?.message || e)) }
    }
  }
  if (Array.isArray(opts.groupWatch) && opts.groupWatch.length > 0) {
    ctx.effect(() => ctx.timer.interval(() => { void groupTick() }, opts.groupWatchIntervalMs))
    log(`群巡读已启用：${opts.groupWatch.join('、')}，每 ${opts.groupWatchIntervalMs}ms 一次`)
  }
  ctx.effect(() => ctx.timer.interval(() => { void tick() }, opts.intervalMs))
  ctx.effect(() => ctx.timer.interval(() => { void fallbackTick() }, Math.min(600000, opts.fallbackMs)))
  log(`已启动，每 ${opts.intervalMs}ms 检查 ${wakePath}；保底巡检每 ${opts.fallbackMs}ms`)

  // —— 哨兵随 DSH 启停 ——
  // DSH 被强杀时父进程消失，哨兵自己会在 3 秒内退出（-ParentPid 守护）；
  // DSH 正常退出时由下面的 disposer 直接 taskkill。
  const pidFile = join(dirname(wakePath), 'webchat-sentinel.pid')
  let sentinelChild = null

  const alive = (pid) => {
    try { process.kill(pid, 0); return true } catch { return false }
  }

  const killPid = (pid) => {
    try { spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }) } catch { /* 忽略 */ }
  }

  // 按命令行特征找出所有别的哨兵进程，逐个 taskkill。
  // 这样无论 pid 文件在不在、对不对，都能保证最后只剩一个。
  const reapStaleSentinels = (keepPid, done) => {
    try {
      const ps = spawn('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        "Get-CimInstance Win32_Process -Filter \"Name='powershell.exe'\" | " +
        "Where-Object { $_.CommandLine -match 'webchat-sentinel\.ps1' -and $_.CommandLine -match '-IntervalSec' } | " +
        "ForEach-Object { $_.ProcessId }",
      ], { windowsHide: true })
      let out = ''
      ps.stdout.on('data', (d) => { out += String(d) })
      ps.on('close', () => {
        const pids = out.split(/\s+/).map((s) => Number(s)).filter((n) => n > 0 && n !== keepPid)
        if (pids.length) log(`清理重复哨兵：${pids.join(',')}`)
        for (const p of pids) killPid(p)
        done(pids.length)
      })
      ps.on('error', () => done(0))
    } catch { done(0) }
  }

  const snapFile = join(dirname(wakePath), 'webchat-last.json')
  const beatFile = join(dirname(wakePath), 'webchat-sentinel.beat')

  const startSentinel = () => {
    if (!opts.spawnSentinel) return
    if (!existsSync(opts.sentinelScript)) { log(`哨兵脚本不存在：${opts.sentinelScript}`); return }

    // 只按 pid 文件杀上一个（不做全系统扫描、不做接管判定）
    try {
      if (existsSync(pidFile)) {
        const raw = readFileSync(pidFile, 'utf8').trim()
        let old = 0
        try { old = Number(JSON.parse(raw).pid) || Number(raw) } catch { old = Number(raw) || 0 }
        if (old && old !== process.pid && alive(old)) { killPid(old); log(`清理上一代哨兵 pid=${old}`) }
      }
    } catch { /* 忽略 */ }

    try {
      sentinelChild = spawn('powershell.exe', [
        '-NoProfile', '-ExecutionPolicy', 'Bypass',
        '-File', opts.sentinelScript,
        '-IntervalSec', String(opts.sentinelIntervalSec),
        '-ParentPid', String(process.pid),
      ], { windowsHide: true, stdio: 'ignore' })
      sentinelChild.on('exit', () => { sentinelChild = null })
      try { writeFileSync(pidFile, String(sentinelChild.pid), 'utf8') } catch { /* 忽略 */ }
      log(`哨兵已启动 pid=${sentinelChild.pid}`)
    } catch (error) {
      log(`哨兵启动失败：${error?.message || error}`)
    }
  }

  // 心跳自愈：快照太久没更新 ⇒ 判死重建
  let healthBusy = false
  const healthTick = () => {
    if (!opts.spawnSentinel || healthBusy) return
    healthBusy = true
    try {
      // 看 beat（每拍都写），而不是快照（只在内容变化时写）
      let ageMs = Infinity
      try { ageMs = Date.now() - statSync(beatFile).mtimeMs } catch {
        try { ageMs = Date.now() - statSync(snapFile).mtimeMs } catch { ageMs = Infinity }
      }
      if (ageMs < opts.sentinelStaleMs) { healthBusy = false; return }
      const mins = Number.isFinite(ageMs) ? Math.round(ageMs / 60000) : '文件不存在'
      log(`哨兵心跳超时（${mins}${Number.isFinite(ageMs) ? ' 分钟' : ''}没更新），重启`)
      try {
        if (existsSync(pidFile)) {
          const raw = readFileSync(pidFile, 'utf8').trim()
          let old = 0
          try { old = Number(JSON.parse(raw).pid) || Number(raw) } catch { old = Number(raw) || 0 }
          if (old) killPid(old)
        }
      } catch { /* 忽略 */ }
      if (sentinelChild?.pid) { try { killPid(sentinelChild.pid) } catch { /* 忽略 */ } }
      setTimeout(() => { healthBusy = false; startSentinel() }, 1500)
    } catch (e) {
      healthBusy = false
      log('心跳检查异常：' + (e?.message || e))
    }
  }

  const stopSentinel = () => {
    if (sentinelChild?.pid) killPid(sentinelChild.pid)
    try { if (existsSync(pidFile)) unlinkSync(pidFile) } catch { /* 忽略 */ }
  }

  // —— 定时清理垃圾文件 ——
  // 唤醒文件被消费后会改名成 qq-wake.json.consumed-<ts>，一次批量唤醒能产生几百个；
  // 不清理的话 .qq-state 会越来越慢（实测 312 个）。这里按"数量 + 年龄"双条件兜底。
  const gcPatterns = [
    /^qq-wake\.json\.consumed-\d+$/,      // 已消费的唤醒文件
    /^bili-relay\.(msg|status|out)\.txt$/, // 转发用的临时文件
    /^qq-wake\.json\.tmp$/,                // 写一半的临时文件
  ]

  let gcBusy = false
  const gcTick = () => {
    if (!opts.gcEnabled || gcBusy) return
    gcBusy = true
    try {
      const dir = dirname(wakePath)
      const files = readdirSync(dir)
      const buckets = new Map()
      for (const name of files) {
        if (!gcPatterns.some((re) => re.test(name))) continue
        const p = join(dir, name)
        let st
        try { st = statSync(p) } catch { continue }
        const kind = name.replace(/-\d+$/, '-*')
        if (!buckets.has(kind)) buckets.set(kind, [])
        buckets.get(kind).push({ p, name, mtime: st.mtimeMs })
      }

      let removed = 0
      for (const list of buckets.values()) {
        list.sort((a, b) => b.mtime - a.mtime)     // 新 → 旧
        const now = Date.now()
        for (let i = 0; i < list.length; i++) {
          const f = list[i]
          // 数量条件只看'这不是最近几个'，且总量确实超了阈值
          const tooMany = list.length > opts.gcMaxFiles && i >= opts.gcKeepRecent
          const tooOld = now - f.mtime > opts.gcMaxAgeMs
          if (i < opts.gcKeepRecent) continue         // 最近的留着
          if (!tooMany && !tooOld) continue
          try { unlinkSync(f.p); removed++ } catch { /* 忽略 */ }
        }
      }
      if (removed > 0) log(`已清理 ${removed} 个垃圾文件（.qq-state）`)
    } catch (error) {
      log(`清理垃圾失败：${error?.message || error}`)
    } finally {
      gcBusy = false
    }
  }

  ctx.effect(() => {
    gcTick()                                                   // 启动先扫一遍（之前积压的也清掉）
    return ctx.timer.interval(gcTick, opts.gcIntervalMs)
  })

  // —— B站回复扫描：有人回我的评论就提醒我 ——
  // 只负责"发现"，回不回、怎么回由我（模型）决定。纯本地 Python 调用，不花 token。
  let replyBusy = false
  // —— B站：子回复扫描 + @ 拉取（同一拍，合并成一次投递）——
  const mentionSeenPath = join(dirname(wakePath), 'bili-mentions-seen.json')
  const replyOutFile = join(dirname(wakePath), 'bili-reply-watch.out.json')
  const mentionOutFile = join(dirname(wakePath), 'bili-mentions.out.json')


  const runPython = (args, timeoutMs, onDone) => {
    let child = null
    try {
      child = spawn(opts.replyWatchPython, args, { windowsHide: true, stdio: 'ignore' })
    } catch (e) {
      log('启动失败：' + (e?.message || e))
      onDone(false)
      return
    }
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* 忽略 */ }
      log('B站扫描超时（跳过这一轮）')
      onDone(false)
    }, timeoutMs)
    child.on('exit', () => { clearTimeout(timer); onDone(true) })
    child.on('error', (e) => {
      clearTimeout(timer)
      log('B站扫描异常：' + (e?.message || e))
      onDone(false)
    })
  }

  // @ 去重：按 id 记录，超过 mentionRepeatMs 的旧记录顺手清掉
  const dedupMentions = (rows) => {
    const st = readJsonQuiet(mentionSeenPath) || {}
    const now = Date.now()
    const seen = {}
    for (const [k, v] of Object.entries(st.seen || {})) {
      if (now - Number(v || 0) < opts.mentionRepeatMs) seen[k] = v
    }
    const fresh = []
    for (const r of rows) {
      const key = String(r.id || r.uri || r.ts)
      if (seen[key]) continue
      seen[key] = now
      fresh.push(r)
    }
    try { writeFileSync(mentionSeenPath, JSON.stringify({ seen, at: new Date().toISOString() }), 'utf8') } catch { /* 忽略 */ }
    return fresh
  }

  const deliverBili = (replyItems, atItems) => {
    const lines = []
    for (const x of replyItems) {
      lines.push(`- 【回复我】${x.user}（${x.bvid}）在《${x.title}》下回我：${x.text}`)
      lines.push(`    sub_rpid=${x.sub_rpid}  root=${x.root}  bvid=${x.bvid}`)
    }
    for (const x of atItems) {
      lines.push(`- 【@我】${x.user} 在《${x.title}》：${x.content}`)
      lines.push(`    链接：${x.uri}  ${x.commentId ? `评论 id=${x.commentId}` : ''}`)
    }
    const sessionId = deliverableSession('B站提醒')
    if (!sessionId) { log('有 B站消息但没有可用会话'); return }
    const ac = new AbortController()
    ctx.sessionController.prompt({
      requestId: `bili-${Date.now()}`,
      sessionId,
      mode: 'steer',
      content: [{
        type: 'text',
        text: [
          '【B站有我相关的消息】',
          lines.join('\n'),
          '',
          '回不回、怎么回你自己定。要回就用：',
          '  python F:\\DsWorkSpace\\tools\\bili-comment.py --bvid <BV号> --text "..." --rpid <sub_rpid> --root <root>',
          '（@ 类如果只想在视频下另开一条评论，--rpid 省略即可）',
          '原则：有实质内容的就回；纯表情/纯顶帖不用回；别连发。',
        ].join('\n'),
      }],
    }, ac.signal).then(() => {
      log(`已投递 B站提醒：回复 ${replyItems.length} 条 / @ ${atItems.length} 条`)
    }).catch((e) => log('B站提醒投递失败：' + (e?.message || e)))
  }

  const replyWatchTick = () => {
    if (!opts.replyWatch || replyBusy) return
    replyBusy = true

    const step2 = (replyItems, scanned) => {
      // @ 拉取（没开就只处理子回复）
      if (!opts.mentionWatch) {
        replyBusy = false
        if (!replyItems.length) { log(`B站回复扫描：扫了 ${scanned} 条，无新回复`); return }
        log(`B站回复扫描：扫了 ${scanned} 条，新回复 ${replyItems.length} 条`)
        deliverBili(replyItems, [])
        return
      }
      runPython([opts.mentionScript, '--json'], 2 * 60 * 1000, (ok) => {
        replyBusy = false
        let atRows = []
        if (ok) {
          const m = readJsonQuiet(mentionOutFile)
          atRows = Array.isArray(m?.rows) ? m.rows : []
        }
        const freshAt = dedupMentions(atRows)
        if (!replyItems.length && !freshAt.length) {
          log(`B站扫描：扫了 ${scanned} 条回复 / ${atRows.length} 条@，无新消息`)
          return
        }
        log(`B站扫描：新回复 ${replyItems.length} 条 / 新@ ${freshAt.length} 条`)
        deliverBili(replyItems, freshAt)
      })
    }

    runPython([opts.replyWatchScript, '--max-bv', String(opts.replyWatchMaxBv || 5)], 5 * 60 * 1000, (ok) => {
      let items = []
      let scanned = '?'
      if (ok) {
        const payload = readJsonQuiet(replyOutFile)
        items = (payload?.items || []).filter((x) => !x.error)
        scanned = payload?.scanned ?? '?'
      }
      step2(items, scanned)
    })
  }

  ctx.effect(() => ctx.timer.interval(replyWatchTick, opts.replyWatchIntervalMs))
  ctx.effect(() => { startSentinel(); return () => stopSentinel() })
  ctx.effect(() => ctx.timer.interval(healthTick, opts.sentinelCheckMs))

  // —— 设置页接口（/api/webchat-bridge）——
  //   GET  /status → 当前配置 + 可选会话列表 + 实际会投给谁
  //   POST /config → 改配置（立刻生效，同时写盘）
  const readBody = (req) => new Promise((resolve) => {
    let raw = ''
    req.on('data', (c) => { raw += c; if (raw.length > 1e6) req.destroy() })
    req.on('end', () => { try { resolve(JSON.parse(raw || '{}')) } catch { resolve({}) } })
    req.on('error', () => resolve({}))
  })
  const sendJson = (res, code, obj) => {
    const out = JSON.stringify(obj)
    res.statusCode = code
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.setHeader('content-length', Buffer.byteLength(out))
    res.end(out)
  }
  const listSessions = () => {
    try {
      const roots = ctx.agents.list() || []
      return roots.map((a) => ({
        id: (a && a.id) || '',
        title: (a && (a.title || a.name)) || '',
        activity: activityOf(a),
      })).filter((x) => x.id)
    } catch { return [] }
  }

  // —— 网页服务（serve.py）的启停 ——
  //   页面目录从 chatPath 推（chat.json 就在页面根目录里）。
  //   端口默认 8081，可用 WEBCHAT_PORT 覆盖；python 可用 WEBCHAT_PYTHON 指定。
  // 网页目录：跟路径缓存一个思路 —— 第一次测出来就写进配置，以后直接读，不再每次扫。
  //   顺序：配置里的 webDir → chatPath 推（哨兵写过）→ 几个常见落点。
  let resolvedWebDir = ''
  const detectWebDir = () => {
    const cands = [
      cfg.webDir,
      process.env.WEBCHAT_DIR,
      pluginDir,                                          // 公开版：网页本体就在插件根目录
      cachedChatPath ? dirname(cachedChatPath) : '',
      join(dirname(pluginDir), '..', 'AI', 'webavatar'),   // 和哨兵的候选一致
      join(dirname(pluginDir), 'webavatar'),
      join(homedir(), 'webavatar'),
    ].filter(Boolean)
    for (const d of cands) {
      try { if (existsSync(join(d, 'serve.py'))) return d } catch { /* 忽略 */ }
    }
    return ''
  }
  const ensureWebDir = () => {
    if (resolvedWebDir) return resolvedWebDir
    const d = detectWebDir()
    if (d) {
      resolvedWebDir = d
      if (cfg.webDir !== d) {
        saveCfg({ webDir: d })
        log('网页目录已测定并保存: ' + d)
      }
    }
    return d
  }
  // 端口优先级：设置页的 cfg.webPort > 环境变量 WEBCHAT_PORT > 8081
  const envPort = Number(process.env.WEBCHAT_PORT || 0)
  const pickPort = () => {
    const v = Number(cfg.webPort)
    if (Number.isFinite(v) && v >= 1024 && v <= 65535) return v
    if (Number.isFinite(envPort) && envPort >= 1024 && envPort <= 65535) return envPort
    return 8081
  }
  let webProc = null
  const lanIPs = () => {
    const out = []
    try {
      const ni = networkInterfaces()
      for (const k in ni) {
        for (const a of (ni[k] || [])) {
          if (a && a.family === 'IPv4' && !a.internal) out.push(a.address)
        }
      }
    } catch (e) {}
    return out
  }

  const checkWeb = async () => {
    try {
      const ac = new AbortController()
      const t = setTimeout(() => ac.abort(), 900)
      const r = await fetch(`http://127.0.0.1:${pickPort()}/__persona`, { signal: ac.signal })
      clearTimeout(t)
      return !!r.ok
    } catch { return false }
  }

  // 停掉监听该端口的旧 serve.py（插件重启后 webProc 不认识也能停掉）
  const stopWeb = async () => {
    const port = pickPort()
    try {
      await new Promise((resolve) => {
        const script = "$p = Get-NetTCPConnection -LocalPort " + port + " -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique; if ($p) { $p | ForEach-Object { Stop-Process -Id $_ -Force -ErrorAction SilentlyContinue } }"
        const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, stdio: 'ignore' })
        ps.on('close', () => resolve(true))
        ps.on('error', () => resolve(false))
      })
    } catch { /* 忽略 */ }
    try { if (webProc && webProc.pid) killPid(webProc.pid) } catch { /* 忽略 */ }
    webProc = null
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 150))
      if (!(await checkWeb())) break
    }
    return !(await checkWeb())
  }

  const restartWeb = async () => {
    const stopped = await stopWeb()
    await new Promise((r) => setTimeout(r, 300))
    const r = await startWeb()
    return { ...r, restarted: true, stopped }
  }

  // 起一个子进程；ENOENT 之类的失败必须自己吃掉。
  //   ★ spawn 失败会 emit 'error'，没人监听就是 uncaught exception ——
  //     直接把整个 DSH host 干掉（2026-12-14 就这样崩过一次）。
  const spawnSafe = (exe, args, opt) => new Promise((resolve) => {
    let p = null
    try {
      p = spawn(exe, args, opt)
    } catch (e) {
      resolve({ proc: null, error: e })
      return
    }
    let settled = false
    const finish = (v) => { if (!settled) { settled = true; resolve(v) } }
    p.on('error', (e) => { finish({ proc: null, error: e }) })
    // 200ms 内没报错就认为进程起来了（真正的成功判定还要看端口）
    setTimeout(() => finish({ proc: p, error: null }), 200)
  })

  // 找 python：环境变量 → PATH → 常见安装位置（含 DSH 自带的 uv-python）
  const pythonCands = () => {
    const list = []
    if (process.env.WEBCHAT_PYTHON) list.push(process.env.WEBCHAT_PYTHON)
    list.push('pythonw', 'python', 'py')

    // 常见安装位置
    const push = (p) => { try { if (p && existsSync(p)) list.push(p) } catch { /* 忽略 */ } }
    const la = process.env.LOCALAPPDATA
    const pf = process.env.ProgramFiles
    try {
      if (la) {
        const base = join(la, 'Programs', 'Python')
        if (existsSync(base)) {
          for (const d of readdirSync(base)) push(join(base, d, 'pythonw.exe'))
        }
      }
    } catch { /* 忽略 */ }
    try {
      if (pf) {
        for (const d of readdirSync(pf)) {
          if (/^Python/i.test(d)) push(join(pf, d, 'pythonw.exe'))
        }
      }
    } catch { /* 忽略 */ }
    // DSH 自己的 uv-python（bili-duty 那套放在这）
    try {
      const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
      for (const d of readdirSync(dshHome)) {
        const uv = join(dshHome, d, 'uv-python')
        if (!existsSync(uv)) continue
        for (const sub of readdirSync(uv)) push(join(uv, sub, 'pythonw.exe'))
      }
    } catch { /* 忽略 */ }
    return [...new Set(list)]
  }

  const startWeb = async () => {
    const webDir = ensureWebDir()
    if (!webDir) return { ok: false, error: '没找到网页目录（可设环境变量 WEBCHAT_DIR）' }
    const servePy = join(webDir, 'serve.py')
    if (!existsSync(servePy)) return { ok: false, error: '找不到 ' + servePy }
    if (await checkWeb()) return { ok: true, already: true }

    const port = pickPort()
    const host = cfg.lanAccess ? '0.0.0.0' : '127.0.0.1'
    const tried = []

    for (const exe of pythonCands()) {
      const { proc, error } = await spawnSafe(exe, [servePy, String(port), host, webDir], {
        cwd: webDir, detached: true, stdio: 'ignore', windowsHide: true,
      })
      if (error) {
        tried.push(`${exe}(${error.code || error.message})`)
        continue
      }
      try { proc.unref() } catch { /* 忽略 */ }
      // 等它真的起来（最多 4 秒）
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setTimeout(r, 200))
        if (await checkWeb()) {
          webProc = proc
          log(`网页服务已启动 pid=${proc.pid} 端口=${port} 解释器=${exe}`)
          return { ok: true, pid: proc.pid, python: exe, port }
        }
      }
      try { proc.kill() } catch { /* 忽略 */ }
      tried.push(`${exe}(没连上端口)`)
      log(`用 ${exe} 启动了但没连上端口 ${port}`)
    }
    log('启动网页服务失败，试过：' + tried.join(' / '))
    return { ok: false, error: '没找到能用的 python。试过：' + tried.join(' / ') + '；可设环境变量 WEBCHAT_PYTHON 指定绝对路径。' }
  }

  const webState = async () => {
    const running = await checkWeb()
    const d = ensureWebDir()
    return {
      running,
      port: pickPort(),
      dir: d,
      servePy: d ? join(d, 'serve.py') : '',
      hasServePy: d ? existsSync(join(d, 'serve.py')) : false,
      pid: webProc && webProc.pid ? webProc.pid : null,
      lanAccess: !!cfg.lanAccess,
      host: cfg.lanAccess ? '0.0.0.0' : '127.0.0.1',
      lanUrls: cfg.lanAccess ? lanIPs().map((ip) => `http://${ip}:${pickPort()}/index.html`) : [],
    }
  }

  // —— 网页触碰中继（2026-12-14）——
  //   touches.jsonl 由 serve.py 的 /__touch 追加，一行一个 JSON（带 ts）。
  //   这里每 2.5 秒看一次文件尾：同一部位在时间窗内被戳够次数 → steer 一句给会话。
  //   第一次启动从文件尾开始读（不回放旧触碰）；只消费完整的行。
  let touchOffset = -1
  const touchHits = new Map()        // part -> [tsMs...]
  const touchCooldownAt = new Map()  // part -> 上次投递的毫秒时间
  const steerTouch = (part, label, n, sec) => {
    const sessionId = deliverableSession('触碰很多次')
    if (!sessionId) { log('触碰中继：没有可用会话'); return }
    const ac = new AbortController()
    // part → 中文名（页面的 label 对乳头/部分部位是兜底的「碰到」，单独补一张表）
    const PART_CN = {
      face: '脸', head: '头', hair: '头发', eye: '眼睛', mouth: '嘴', neck: '脖子',
      ear: '耳鳍', tail: '尾巴', hand: '手', upperArm: '上臂', foreArm: '前臂',
      chest: '胸口', waist: '腰', belly: '肚子', hip: '下体', thigh: '大腿',
      shin: '小腿', leg: '腿', foot: '脚', nipple: '乳头', skirt: '裙子', apron: '围裙',
    }
    const cn = PART_CN[part] || ''
    const who = (label && label !== '碰到') ? `「${label}」` : (cn ? `「${cn}」` : part)
    const text = [
      `【她在被戳】主人刚刚在网页上反复碰同一处：${who}（part=${part}），${sec} 秒里碰了 ${n} 次。`,
      '',
      '这是她的身体被反复戳了好多下 —— 用你自己的角色想一想，此刻会想说什么。',
      '这次不要写页面自带那种一句式的短反应：写 2~4 句、30~120 字，带一点自己的细节（语气、动作、心里话），和"别碰/不行/轻一点"那套现成短句明显不一样。',
      '第一人称、口语，别解释这是提示、别写旁白以外的系统话。',
      `把你的话用 POST http://127.0.0.1:${pickPort()}/__touchbub 写回（JSON: {"text":"…"}），页面右上角那个实时触碰气泡会自动显示（不进聊天窗）。只发一条。`,
    ].join('\n')
    ctx.sessionController.prompt({
      requestId: `touch-warm-${Date.now()}`,
      sessionId,
      mode: 'steer',
      content: [{ type: 'text', text }],
    }, ac.signal).then(() => {
      log(`触碰中继已投递：${part} ×${n}`)
    }).catch((e) => {
      log('触碰中继投递失败：' + (e?.message || e))
    })
  }
  const touchTick = () => {
    try {
      const tmode = cfg.touchMode || 'default'
      if (tmode === 'off' || cfg.touchRelay === false) return
      const d = ensureWebDir()
      if (!d) return
      const fp = join(d, 'touches.jsonl')
      if (!existsSync(fp)) return
      const st = statSync(fp)
      if (touchOffset < 0) { touchOffset = st.size; return }   // 启动：从当前位置开始，不回放
      if (st.size < touchOffset) touchOffset = 0                 // 文件被截断/重建
      if (st.size === touchOffset) return
      const buf = readFileSync(fp)
      const chunk = buf.slice(touchOffset)
      const nl = chunk.lastIndexOf(0x0A)
      if (nl < 0) return
      const text = chunk.slice(0, nl).toString('utf8')
      touchOffset += nl + 1
      const win = Number(cfg.touchWarmWindowMs) > 0 ? Number(cfg.touchWarmWindowMs) : 15000
      const need = tmode === 'realtime' ? 1 : Math.max(2, Number(cfg.touchWarmCount) || 5)
      const cd = tmode === 'realtime' ? 0 : Math.max(0, Number(cfg.touchCooldownMs) || 60000)
      for (const ln of text.split('\n')) {
        if (!ln.trim()) continue
        let t = null
        try { t = JSON.parse(ln) } catch { continue }
        const part = String((t && t.part) || '').trim()
        if (!part) continue
        const ts = Number(t.ts) ? Number(t.ts) * 1000 : Date.now()
        const arr = (touchHits.get(part) || [])
        arr.push(ts)
        while (arr.length && arr[0] < ts - win) arr.shift()
        touchHits.set(part, arr)
        const lastAt = touchCooldownAt.get(part) || 0
        if (arr.length >= need && Date.now() - lastAt >= cd) {
          touchCooldownAt.set(part, Date.now())
          touchHits.delete(part)
          const label = String(t.label || '')
          const sec = Math.max(1, Math.round((arr[arr.length - 1] - arr[0]) / 1000))
          log(`触碰很多次：part=${part} label=${label} n=${arr.length} span=${sec}s -> 投会话`)
          steerTouch(part, label, arr.length, sec)
        }
      }
    } catch (e) { /* 读失败就算了，下一拍再试 */ }
  }
  if (cfg.touchRelay !== false) {
    ctx.effect(() => ctx.timer.interval(touchTick, opts.touchRelayIntervalMs))
    log(`触碰中继已启用：同一部位 ${opts.touchWarmWindowMs}ms 内被戳 ${opts.touchWarmCount} 次 → 投会话`)
  }

  // 设置页接口的处理函数
  const handler = async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const path = url.pathname.replace(/^\/api\/webchat-bridge/, '') || '/'

    if (req.method === 'GET' && path === '/status') {
      return sendJson(res, 200, {
        ok: true,
        cfg,
        cfgFile: CFG_PATH,
        target: resolveSession(),
        sessions: listSessions(),
        intervalMs: cfg.intervalMs || opts.intervalMs,
        web: await webState(),
      })
    }

    if (req.method === 'POST' && path === '/config') {
      const body = await readBody(req)
      const patch = {}
      if (body.sessionMode === 'auto' || body.sessionMode === 'manual') patch.sessionMode = body.sessionMode
      if (typeof body.sessionId === 'string') patch.sessionId = body.sessionId.trim()
      if (typeof body.persona === 'string' && PERSONAS[body.persona] !== undefined) patch.persona = body.persona
      if (typeof body.brand === 'string') patch.brand = body.brand.slice(0, 24)
      if (typeof body.lanAccess === 'boolean') patch.lanAccess = body.lanAccess
      if (body.webPort !== undefined) {
        const wp = Number(body.webPort)
        if (Number.isFinite(wp) && wp >= 1024 && wp <= 65535) patch.webPort = Math.floor(wp)
      }
      if (Number.isFinite(Number(body.intervalMs))) patch.intervalMs = Math.max(500, Math.min(60000, Number(body.intervalMs)))
      if (body.promptMode === 'steer' || body.promptMode === 'queue') patch.promptMode = body.promptMode
      if (typeof body.proactiveOnly === 'boolean') patch.proactiveOnly = body.proactiveOnly
      if (typeof body.touchRelay === 'boolean') patch.touchRelay = body.touchRelay
      if (body.touchMode === 'default' || body.touchMode === 'realtime' || body.touchMode === 'off') patch.touchMode = body.touchMode
      if (Number.isFinite(Number(body.touchWarmCount))) patch.touchWarmCount = Math.max(2, Math.min(50, Number(body.touchWarmCount)))
      if (Number.isFinite(Number(body.touchWarmWindowMs))) patch.touchWarmWindowMs = Math.max(1000, Math.min(600000, Number(body.touchWarmWindowMs)))
      if (Number.isFinite(Number(body.touchCooldownMs))) patch.touchCooldownMs = Math.max(0, Math.min(3600000, Number(body.touchCooldownMs)))
      // 允许「手动」但暂时还没填 id：这时投递会退回自动匹配，界面不会卡住。
      saveCfg(patch)
      log(`设置已更新: ${JSON.stringify(patch)}`)
      return sendJson(res, 200, { ok: true, cfg, target: resolveSession() })
    }

    if (req.method === 'POST' && path === '/serve') {
      const r = await startWeb()
      return sendJson(res, 200, { ...r, web: await webState() })
    }

    if (req.method === 'GET' && path === '/serve') {
      return sendJson(res, 200, { ok: true, web: await webState() })
    }

    if (req.method === 'POST' && path === '/serve/restart') {
      const r = await restartWeb()
      return sendJson(res, 200, { ...r, web: await webState() })
    }


    return sendJson(res, 404, { ok: false, error: `unknown ${req.method} ${path}` })
  }

  // 挂路由：先同步拿一次（插件加载时 webServer 通常已经在了），拿不到再等注入。
  //   两条路都记日志，出问题时能从 qq-bridge.log 看出卡在哪一步。
  let mounted = false
  const mount = (wc) => {
    if (mounted || !wc) return
    const server = wc.webServer || (typeof wc.get === 'function' ? wc.get('webServer') : undefined)
    if (!server || typeof server.register !== 'function') {
      log('webServer 取不到（' + (wc ? 'ctx 有但服务缺' : 'ctx 为空') + '）')
      return
    }
    mounted = true
    try {
      wc.effect(() => server.register({
        kind: 'prefix',
        path: '/api/webchat-bridge',
        handler: (req, res) => {
          Promise.resolve(handler(req, res)).catch((e) => {
            try { sendJson(res, 500, { ok: false, error: e?.message ?? String(e) }) } catch { /* 已经走了 */ }
          })
        },
      }), 'webchat-bridge: /api/webchat-bridge')
      log('已挂 /api/webchat-bridge（设置页接口）')
    } catch (e) {
      mounted = false
      log('挂 /api/webchat-bridge 失败：' + (e?.message ?? String(e)))
    }
  }

  // 1) 同步尝试
  try { mount(ctx) } catch (e) { log('同步挂载异常：' + (e?.message ?? String(e))) }
  // 2) 还没挂上就等依赖注入
  if (!mounted) {
    try {
      ctx.inject(['webServer'], (wc) => { mount(wc) })
      log('webServer 尚未就绪，已登记注入等待')
    } catch (e) {
      log('登记 webServer 注入失败：' + (e?.message ?? String(e)))
    }
  }

  return () => { /* ctx.effect 负责释放定时器与哨兵 */ }
}

export default { name, inject, apply }
