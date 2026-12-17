# webchat-bridge — DSH 设置页「网页会话」

给 DeepSeek Harness（DSH）用的设置页插件：在「设置 → 网页会话」里配置并启停网页服务、角色名字与人格、实时互动（触碰反馈）等。

## 页面里有什么

- **投递到哪个会话**：自动（按活动时间挑最近在跑的会话）/ 手动（钉死一个）
- **网页服务**：运行状态、启动 / 重启、端口（默认 8081）、允许局域网访问
- **开发者选项**：打开开发网页（`?dev=1`；只有本机版页面带调试面板）
- **角色名字**：浏览器标签、加载页、对话气泡里的名字
- **角色人格**：默认 / 病娇 / 可爱 / 御姐 / 傲娇
- **实时互动（触碰反馈）**：默认（同一部位 15 秒内被戳 5 次才投一次）/ 完全实时 / 关闭
- **投递方式**：插话（steer）/ 排队（queue），以及轮询间隔

## 依赖

- DeepSeek Harness（桌面端 / Web 端）
- 本仓库根目录的网页本体：`index.html`、`js/`、`models/`、`serve.py`
- Windows + PowerShell（`serve.py` 负责起网页服务，`webchat-sentinel.ps1` 负责盯 `chat.json`）

## 安装

1. 把整个 `webchat-bridge/` 文件夹复制到你的 DSH profile 的 `node_modules/@local/webchat-bridge/`
   （也可以按 DSH 的本地插件方式载入；`package.json` 的包名是 `@local/webchat-bridge`）
2. 重启 DSH，设置里就会出现「网页会话」页
3. 如果「网页服务」找不到网页目录：设环境变量 `WEBCHAT_DIR` 指向网页本体目录（里面要有 `index.html` 和 `serve.py`），或者把网页本体放到默认探测的位置（`~/webavatar` 等）
4. 打开「设置 → 网页会话」→ 网页服务 → 启动（端口默认 8081）

## 它怎么工作

- 网页端把聊天消息 POST 到 `serve.py` 的 `/__say`，写进网页目录的 `chat.json`
- 随插件附带的 `webchat-sentinel.ps1` 盯着 `chat.json`，发现用户新消息就写 `chat-wake.json`
- 插件读到 `chat-wake.json`，把内容 steer 进当前 DSH 会话；然后模型用 `/__say` 把回复写回网页
- 触碰反馈同理：页面点模型 → `/__touch` → `touches.jsonl`，插件按「实时互动」档位决定要不要投递

## 说明

- 默认状态目录在插件目录的 `.qq-state/` 下（`webchat-sentinel.ps1` 也会用这里）
- 插件里还留着一些作者自用的历史可选功能（QQ / B 站转发、语音中继等），默认全部关闭；不使用可以忽略
- 不需要「网页聊天 ↔ 会话联动」的话，只用静态服务器跑网页本体也可以，不必装这个插件
