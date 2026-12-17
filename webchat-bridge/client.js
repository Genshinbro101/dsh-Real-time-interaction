/**
 * webchat-bridge —— 浏览器半端：设置里的一页「网页会话」
 *
 * 约定（与其它设置页插件一致）：
 *   1. client bundle 不是 ESM，是自注册脚本：window.__ModuleLoader__.load({ id, factory })
 *   2. 进「设置」靠 slots.inject('settings.section', ...)，label 就是左侧导航那一项
 *   3. 宿主那边开了 /api/webchat-bridge，这一页只做 fetch
 *
 * 交互约定（2026-12-14 改）：所有控件只改本地草稿，点「保存」才提交。
 *   之前是改一下就立刻保存，结果点「手动」被宿主的校验挡回来，整个面板卡住。
 */
window.__ModuleLoader__.load({
  id: '@local/webchat-bridge',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    const API = '/api/webchat-bridge'

    const asJson = async (res) => {
      if (res.ok) return res.json()
      throw new Error('HTTP ' + res.status)
    }
    const jget = async (p) => asJson(await fetch(API + p, { credentials: 'same-origin' }))
    const jpost = async (p, body) => asJson(await fetch(API + p, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
    }))

    // 角色人格：这一栏对应的是触碰反馈那套语气，不是书面文风。
    const PERSONAS = [
      { id: 'default', label: '默认', note: '跟随当前会话' },
      { id: 'yandere', label: '病娇', note: '黏、占有欲' },
      { id: 'cute', label: '可爱', note: '软、带语气词' },
      { id: 'onee', label: '御姐', note: '从容、带调笑' },
      { id: 'tsundere', label: '傲娇', note: '嘴硬心软' },
    ]

    const CSS = `
[data-wb-page]{display:flex;flex-direction:column;gap:18px;padding:2px 2px 8px;max-width:640px;}
[data-wb-sec]{display:flex;flex-direction:column;gap:8px;}
[data-wb-h]{font-size:11px;font-weight:600;letter-spacing:.04em;color:var(--dsw-alias-label-tertiary,#9aa0a6);}
[data-wb-row]{display:flex;align-items:center;gap:10px;}
[data-wb-grow]{flex:1;min-width:0;}
[data-wb-note]{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,#9aa0a6);}
[data-wb-note][data-warn]{color:#d97706;}
[data-wb-note][data-ok]{color:#16a34a;}
[data-wb-seg]{display:flex;gap:6px;}
[data-wb-seg] button{flex:1;padding:6px 0;border-radius:8px;cursor:pointer;font-size:12px;
  border:1px solid var(--dsw-alias-border-default,rgba(128,128,128,.28));
  background:transparent;color:inherit;}
[data-wb-seg] button[data-on]{background:#3b82f6;border-color:#3b82f6;color:#fff;}
[data-wb-seg] button small{display:block;font-size:10px;opacity:.75;margin-top:2px;}
[data-wb-in]{width:100%;box-sizing:border-box;padding:8px 12px;border-radius:8px;font:inherit;font-size:13px;
  color:inherit;border:1px solid var(--dsw-alias-border-default,rgba(128,128,128,.28));
  background:var(--dsw-alias-bg-base,transparent);}
[data-wb-num]{width:110px;padding:6px 10px;border-radius:8px;font:inherit;font-size:13px;color:inherit;
  border:1px solid var(--dsw-alias-border-default,rgba(128,128,128,.28));
  background:var(--dsw-alias-bg-base,transparent);}
[data-wb-btn]{padding:7px 14px;border-radius:8px;cursor:pointer;font:inherit;font-size:13px;
  border:1px solid var(--dsw-alias-border-default,rgba(128,128,128,.28));
  background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.14));color:inherit;}
[data-wb-btn][disabled]{opacity:.5;cursor:default;}
[data-wb-btn][data-primary]{background:#3b82f6;border-color:#3b82f6;color:#fff;}
[data-wb-sel]{width:100%;box-sizing:border-box;padding:7px 10px;border-radius:8px;font:inherit;font-size:12px;
  color:inherit;border:1px solid var(--dsw-alias-border-default,rgba(128,128,128,.28));
  background:var(--dsw-alias-bg-base,transparent);}
[data-wb-mono]{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:11px;word-break:break-all;}
[data-wb-help]{border:1px solid var(--dsw-alias-border-default,rgba(128,128,128,.22));border-radius:10px;padding:10px 14px;}
[data-wb-help] summary{cursor:pointer;font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary,#cfd6e2);list-style:none;}
[data-wb-help] summary::-webkit-details-marker{display:none;}
[data-wb-help] summary::before{content:'▸ ';opacity:.7;}
[data-wb-help][open] summary::before{content:'▾ ';}
[data-wb-help-body]{display:flex;flex-direction:column;gap:8px;margin-top:10px;font-size:12px;line-height:20px;}
[data-wb-ol]{margin:0;padding-left:20px;display:flex;flex-direction:column;gap:2px;}
[data-wb-savebar]{display:flex;align-items:center;gap:10px;position:sticky;bottom:0;padding:10px 0;
  background:linear-gradient(to top,var(--dsw-alias-bg-base,rgba(0,0,0,.02)) 60%,transparent);}
`

    const FIELDS = ['sessionMode', 'sessionId', 'persona', 'brand', 'webPort', 'lanAccess', 'promptMode', 'intervalMs', 'touchMode']
    const pick = (o) => {
      const out = {}
      for (const k of FIELDS) if (o && o[k] !== undefined) out[k] = o[k]
      return out
    }
    const same = (a, b) => JSON.stringify(pick(a)) === JSON.stringify(pick(b))

    function Panel() {
      const [st, setSt] = React.useState(null)
      const [draft, setDraft] = React.useState(null)
      const [busy, setBusy] = React.useState('')
      const [msg, setMsg] = React.useState('')
      const [bad, setBad] = React.useState(false)
      const alive = React.useRef(true)
      React.useEffect(() => () => { alive.current = false }, [])

      const cur = draft || (st && st.cfg) || null
      const dirty = !!(draft && st && !same(draft, st.cfg))

      const load = React.useCallback(async () => {
        try {
          const s = await jget('/status')
          if (alive.current) setSt(s)
        } catch (e) {
          if (alive.current) { setMsg('读状态失败：' + e.message); setBad(true) }
        }
      }, [])
      React.useEffect(() => { load() }, [load])

      const set = (patch) => setDraft({ ...(cur || {}), ...patch })

      const restartWeb = async () => {
        setBusy('restart'); setMsg('');
        try {
          const r = await jpost('/serve/restart', {});
          if (!alive.current) return;
          if (r && r.ok) { setMsg('网页服务已重启'); setBad(false); }
          else { setMsg((r && r.error) || '重启失败'); setBad(true); }
          await load();
        } catch (e) {
          if (alive.current) { setMsg('重启失败：' + e.message); setBad(true); }
        } finally {
          if (alive.current) setBusy('');
        }
      }

      const submit = async () => {
        if (!draft) return
        setBusy('save')
        setMsg('')
        try {
          const s = await jpost('/config', pick(draft))
          if (!alive.current) return
          if (s && s.ok === false) {
            setMsg(s.error || '保存失败'); setBad(true); return
          }
          setSt({ ...(st || {}), ok: true, cfg: s.cfg, target: s.target })
          setDraft(null)
          setMsg('已保存。刷新 webavatar 页面后，触碰台词才会换成新人格。')
          setBad(false)
        } catch (e) {
          if (!alive.current) return
          setMsg('保存失败：' + e.message); setBad(true)
        } finally {
          if (alive.current) setBusy('')
        }
      }

      if (!st || !cur) {
        return h('div', { 'data-wb-page': '' },
          h('div', { 'data-wb-h': '' }, '网页会话'),
          h('div', { 'data-wb-note': '' }, msg || '读取中……'))
      }

      const manual = cur.sessionMode === 'manual'
      const sessions = st.sessions || []
      const canSave = dirty && busy !== 'save'

      return h('div', { 'data-wb-page': '' },

        h('div', { 'data-wb-sec': '' },
          h('div', { 'data-wb-h': '' }, '投递到哪个会话'),
          h('div', { 'data-wb-seg': '' },
            h('button', {
              'data-on': manual ? undefined : '',
              onClick: () => set({ sessionMode: 'auto' }),
            }, '自动', h('small', null, '按活动时间挑')),
            h('button', {
              'data-on': manual ? '' : undefined,
              onClick: () => set({ sessionMode: 'manual' }),
            }, '手动', h('small', null, '钉死一个'))),
          manual
            ? [
                sessions.length
                  ? h('select', {
                      'data-wb-sel': '',
                      value: cur.sessionId || '',
                      onChange: (e) => set({ sessionId: e.target.value }),
                    },
                      h('option', { value: '' }, '— 从列表里选 —'),
                      sessions.map((s) => h('option', { key: s.id, value: s.id },
                        (s.title ? s.title + ' · ' : '') + s.id.slice(0, 18) + '…')))
                  : null,
                h('input', {
                  'data-wb-in': '',
                  'data-wb-mono': '',
                  placeholder: 'session-xxxxxxxx-…（也可以在这粘贴）',
                  value: cur.sessionId || '',
                  onChange: (e) => set({ sessionId: e.target.value }),
                }),
                h('div', { 'data-wb-row': '' },
                  h('button', {
                    'data-wb-btn': '',
                    onClick: async () => {
                      try {
                        const t = ((await navigator.clipboard.readText()) || '').trim()
                        if (!t) { setMsg('剪贴板是空的'); setBad(true); return }
                        set({ sessionId: t })
                        setMsg('已填入，点「保存」生效')
                        setBad(false)
                      } catch (e) {
                        setMsg('读剪贴板失败：' + e.message + '（可以手动粘贴）')
                        setBad(true)
                      }
                    },
                  }, '从剪贴板填入'),
                  h('div', { 'data-wb-grow': '' }),
                  h('div', { 'data-wb-note': '' }, '会话上右键 →「复制 Session ID」')),
              ]
            : h('div', { 'data-wb-note': '' }, '按会话存储的写入时间挑最近在跑的那个。多个会话同时活跃时，手动模式更准。'),
          h('div', { 'data-wb-note': '' },
            '当前实际会投给：', h('span', { 'data-wb-mono': '' }, st.target || '（没有可用会话）'),
            manual && !cur.sessionId ? '　（手动但没填 id，现在退回自动）' : '')),

        (st && st.web) ? h('div', { 'data-wb-sec': '' },
          h('div', { 'data-wb-h': '' }, '网页服务'),
          h('div', { 'data-wb-row': '' },
            h('span', { 'data-wb-note': '', style: { color: (st.web && st.web.running) ? '#16a34a' : '#d97706' } },
              (st.web && st.web.running) ? ('运行中 · 端口 ' + st.web.port) : '未运行'),
            h('div', { 'data-wb-grow': '' }),
            st.web && st.web.running
              ? h(React.Fragment, null,
                  h('button', {
                    'data-wb-btn': '',
                    onClick: () => { try { window.open('http://127.0.0.1:' + st.web.port + '/index.html', '_blank'); } catch (e) {} },
                  }, '打开网页'),
                  h('button', {
                    'data-wb-btn': '',
                    disabled: busy === 'restart',
                    onClick: restartWeb,
                  }, busy === 'restart' ? '重启中…' : '重启网页服务'))
              : h('button', {
                  'data-wb-btn': '',
                  'data-primary': '',
                  disabled: busy === 'serve',
                  onClick: async () => {
                    setBusy('serve'); setMsg('');
                    try {
                      const r = await jpost('/serve', {});
                      if (!alive.current) return;
                      if (r && r.ok) {
                        setMsg(r.already ? '本来就在跑' : '已启动');
                        setBad(false);
                      } else {
                        setMsg((r && r.error) || '启动失败');
                        setBad(true);
                      }
                      await load();
                    } catch (e) {
                      if (alive.current) { setMsg('启动失败：' + e.message); setBad(true); }
                    } finally {
                      if (alive.current) setBusy('');
                    }
                  },
                }, busy === 'serve' ? '启动中…' : '启动网页服务')),
          h('div', { 'data-wb-row': '' },
            h('div', { 'data-wb-note': '' }, '端口'),
            h('input', {
              'data-wb-num': '',
              type: 'number', min: 1024, max: 65535,
              value: cur.webPort || st.web.port || 8081,
              onChange: (e) => set({ webPort: Number(e.target.value) || 0 }),
            }),
            h('div', { 'data-wb-note': '' }, '改完保存，下次启动用新端口；正在跑的要先停掉')),
          h('div', { 'data-wb-row': '' },
            h('div', { 'data-wb-note': '' }, '允许局域网访问'),
            h('div', { 'data-wb-grow': '' }),
            h('button', {
              'data-wb-btn': '',
              onClick: () => set({ lanAccess: !cur.lanAccess }),
            }, cur.lanAccess ? '开（手机可访问）' : '关（仅本机）')),
          cur.lanAccess
            ? h('div', { 'data-wb-note': '' },
                '局域网地址：', h('span', { 'data-wb-mono': '' },
                  (st.web && st.web.lanUrls && st.web.lanUrls.length) ? st.web.lanUrls.join('  ') : '（未检测到局域网网卡）'),
                h('br', null), '重启网页服务后生效；首次可能要在 Windows 防火墙弹窗里点允许。')
            : h('div', { 'data-wb-note': '' }, '关着时只有本机能打开页面。'),
          h('div', { 'data-wb-note': '' },
            st.web && st.web.hasServePy
              ? ('serve.py: ' + st.web.servePy)
              : '找不到 serve.py（页面目录从 webchat-paths.json 的 chatPath 推）')) : null,

        h('div', { 'data-wb-sec': '' },
          h('div', { 'data-wb-h': '' }, '开发者选项'),
          h('div', { 'data-wb-row': '' },
            h('button', {
              'data-wb-btn': '',
              'data-primary': (st && st.web && st.web.running) ? '' : undefined,
              disabled: !(st && st.web && st.web.running),
              onClick: () => {
                const port = (st && st.web && st.web.port) || 8081;
                try { window.open('http://127.0.0.1:' + port + '/index.html?dev=1', '_blank'); } catch (e) {}
              },
            }, '打开开发网页'),
            h('div', { 'data-wb-grow': '' }),
            h('div', { 'data-wb-note': '' },
              (st && st.web && st.web.running) ? ('端口 ' + st.web.port) : '网页服务没在跑，先去上面启动')),
          h('div', { 'data-wb-note': '' },
            '打开后页面左上角会出现调试按钮：骨骼 / 关节球 / 碰撞箱 / 部位线 / 触发点 / 留点 / 清点 / 心情。',
            h('br', null),
            '这一项只在本机版本里有，开源版不含这个面板。')),

        h('div', { 'data-wb-sec': '' },
          h('div', { 'data-wb-h': '' }, '角色名字'),
          h('input', {
            'data-wb-in': '',
            maxLength: 24,
            placeholder: '留空就用默认（她）',
            value: cur.brand || '',
            onChange: (e) => set({ brand: e.target.value }),
          }),
          h('div', { 'data-wb-note': '' },
            '影响：① 浏览器标签标题　② 加载页上那行字　③ 对话气泡里的发言人名字（默认显示"她"）。',
            h('br', null),
            '不影响：模型文件、台词内容、投递的消息本身。留空就什么都不显示。刷新页面后生效。')),

        h('div', { 'data-wb-sec': '' },
          h('div', { 'data-wb-h': '' }, '角色人格'),
          h('div', { 'data-wb-seg': '' },
            PERSONAS.map((p) => h('button', {
              key: p.id,
              'data-on': cur.persona === p.id ? '' : undefined,
              onClick: () => set({ persona: p.id }),
            }, p.label, h('small', null, p.note))))),

        h('div', { 'data-wb-sec': '' },
          h('div', { 'data-wb-h': '' }, '实时互动（触碰反馈）'),
          h('div', { 'data-wb-seg': '' },
            h('button', {
              'data-on': (cur.touchMode || 'default') === 'default' ? '' : undefined,
              onClick: () => set({ touchMode: 'default' }),
            }, '默认', h('small', null, '5 次一触发')),
            h('button', {
              'data-on': cur.touchMode === 'realtime' ? '' : undefined,
              onClick: () => set({ touchMode: 'realtime' }),
            }, '完全实时', h('small', null, '1 次一触发')),
            h('button', {
              'data-on': cur.touchMode === 'off' ? '' : undefined,
              onClick: () => set({ touchMode: 'off' }),
            }, '关闭', h('small', null, '不触发'))),
          h('div', { 'data-wb-note': '' },
            '默认：同一部位 15 秒内被戳 5 次才投一次；完全实时：每一下都投（token 消耗会明显加快）；关闭：只做页面自带反应，不投会话。保存后立即生效。')),

        h('div', { 'data-wb-sec': '' },
          h('div', { 'data-wb-h': '' }, '投递方式'),
          h('div', { 'data-wb-row': '' },
            h('div', { 'data-wb-seg': '' },
              h('button', {
                'data-on': cur.promptMode === 'steer' ? '' : undefined,
                onClick: () => set({ promptMode: 'steer' }),
              }, '插话', h('small', null, '不排队')),
              h('button', {
                'data-on': cur.promptMode === 'queue' ? '' : undefined,
                onClick: () => set({ promptMode: 'queue' }),
              }, '排队', h('small', null, '等本轮结束'))))),

        h('div', { 'data-wb-sec': '' },
          h('div', { 'data-wb-h': '' }, '轮询间隔（毫秒）'),
          h('div', { 'data-wb-row': '' },
            h('input', {
              'data-wb-num': '',
              type: 'number',
              min: 500, max: 60000, step: 500,
              value: cur.intervalMs || 2000,
              onChange: (e) => set({ intervalMs: Number(e.target.value) || 2000 }),
            }),
            h('div', { 'data-wb-note': '' }, '下次启动才用新值'))),

        msg ? h('div', { 'data-wb-note': '', 'data-warn': bad ? '' : undefined, 'data-ok': bad ? undefined : '' }, msg) : null,

        h('div', { 'data-wb-savebar': '' },
          h('button', {
            'data-wb-btn': '',
            'data-primary': '',
            disabled: !canSave,
            onClick: submit,
          }, busy === 'save' ? '保存中…' : '保存'),
          dirty ? h('div', { 'data-wb-note': '', 'data-warn': '' }, '有未保存的修改') : h('div', { 'data-wb-note': '' }, '改动只在这里，点保存才写入')),
        h('div', { 'data-wb-note': '' }, '配置文件：' + String(st.cfgFile || 'webchat-bridge.config.json')),

        h('div', { 'data-wb-sec': '' },
          h('details', { 'data-wb-help': '' },
            h('summary', null, '怎么用（点开看）'),
            h('div', { 'data-wb-help-body': '' },
              h('div', null, h('b', null, '这个插件做什么'), '：网页聊天框里的字，由哨兵写进唤醒文件，这一页的桥再把它当作「你插的一句话」送进 DSH 会话。没有新消息时什么都不做，不消耗 token。'),
              h('div', null, h('b', null, '怎么拿到会话 ID')),
              h('ol', { 'data-wb-ol': '' },
                h('li', null, '在左侧会话列表里，对目标会话点右键'),
                h('li', null, '选「复制 Session ID」'),
                h('li', null, '回到这一页：切到「手动」→ 点「从剪贴板填入」→ 点「保存」'),
              ),
              h('div', null, h('b', null, '自动 与 手动'), '：自动按会话存储的写入时间挑最近在跑的那个；手动钉死你指定的，最准。手动留空会退回自动。'),
              h('div', null, h('b', null, '角色人格'), '：这一栏控制的是角色说话的语气（触碰反馈那套）。默认 = 不干预，跟随会话/角色原本的设定；选了某种人格，投递时会在消息末尾附一条对应要求。'),
              h('div', null, h('b', null, '投递方式'), '：插话 = 像你直接说一句；排队 = 等当前这轮跑完。'),
              h('div', { 'data-wb-note': '' }, '路径缓存：与桥同目录的 webchat-paths.json（哨兵首次运行时写入，之后直接读，不再扫描）。'),
            )))
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const style = document.createElement('style')
        style.setAttribute('data-plugin-css', 'webchat-bridge')
        style.textContent = CSS
        document.head.appendChild(style)
        ctx.effect(() => () => style.remove(), 'webchat-bridge: 设置页样式')

        const slots = (typeof ctx.get === 'function' ? ctx.get('slots') : undefined) || ctx.slots
        if (!slots) return
        slots.inject('settings.section', () => slots.register(
          { name: 'settings.section', id: 'webchat-bridge', order: 41, label: '网页会话' },
          () => h(Panel),
        ))
      },
    }
  },
})
