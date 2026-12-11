# 修订记录

## 2026-12-11 · 补齐小应用 HTML 本地 1:1 沙箱自检与 `window.notes` 契约

- 原因：Agent 编写小黑笔记 HTML 小应用缺乏本地沙箱验证手段，必须借助已登录浏览器或临时分享反复折腾，且 `docs/agent-api.md` 缺少 `window.notes` 数据桥详细契约。
- 修改：
  - `heinote` CLI 新增 `app-check`（静态体检 + 本机无头浏览器 1:1 沙箱实跑 + 报错/CSP/数据桥/浅深色截图输出）与 `app-dev`（免登录本地沙箱宿主，支持 `--app`/`--db` 代理真实数据源与 `--mock` 离线模拟）；`set-app` 上传前附带非阻塞静态风险提示；
  - `docs/agent-api.md` 补全 `window.notes` 运行时签名、返回形状与错误码；`SKILL.md` 更新小应用编写与自检闭环。

## 2026-12-07 · 升级为跨平台单文件 Go 二进制并支持默认自动静默更新（ITEM-82）

- 原因：旧 Python 脚本依赖本机解释器、Windows 需额外 `.cmd` 包装、`/api/v1/skill.md`
  内嵌 2000 行脚本体积过大，且服务端升级后本地 CLI 缺乏自动同步机制。
- 修改：
  - 将 `heinote` CLI 用纯 Go 标准库重写至 `cli/`，移除 `skills/heinote/heinote` 与
    `heinote.cmd`，发布流水线交叉编译 6 平台静态二进制；
  - 服务端新增 `/api/v1/cli/manifest`、`download`、`install.sh`、`install.ps1`
    按需单飞缓存代理分发，并在 `/api/v1/*` 附带 `X-HeiNote-Version` 响应头；
  - 新增 `version` 与 `self-update`，默认开启后台自动静默更新（`HEINOTE_AUTO_UPDATE=0`
    可关闭）；`/api/v1/skill.md` 瘦身为纯接入文档 + 一行安装命令；
  - 补充 Agent 体验优化：8 大功能域分组帮助与完整单命令 `--help`、`heinote help --json`
    机器可读自省 Schema、`heinote doctor` 一键诊断、子命令与选项智能纠错、全局
    `--compact`/`--quiet`/`--url`/`--token`/`--timeout` 及 502/503/504 瞬时重试。

## 2026-12-01 · Obsidian 批量迁移注意事项

- 原因：教训库 173/174。逐页 POST 手工重建 wikilink 是弯路；全路径链接导入后
  无法解析变纯文本须 insert_page_link 修补；import-status 偶发 500 属可重试。
- 修改：imports 子命令行尾标注 500 可重试；用法表后新增 Obsidian 批量迁移
  坑位清单（全路径链接修补、mention 验证须读块树 JSON、页内自链保持纯文本、
  附件扁平收集）。

## 2026-11-30 · Markdown 带图一步直传、页面生命周期与目录/空间接口补全

- 原因：迁移本地含图笔记需分步上传与插块；Agent 缺空间列表、轻量目录筛选、
  整页更新 CLI、可逆软删/归档与 `POST /pages` 幂等，导致建错页无法清理且
  操作链路冗长。
- 修改：
  - 服务端 `POST /pages`、`PATCH /pages/:id`、`insert_blocks`、数据库条目创建与
    闪念接入 `agentMarkdownToBlockTree`，支持双向解析本空间 `/api/v1/files/...`
    图片与附件块；修复 `obsidian.ts` 相对路径 `./` 与 `../` 解析。
  - 新增 `GET /api/v1/spaces`、增强 `GET /api/v1/pages` 查询参数、支持
    `POST /api/v1/pages` 可选 `requestId` 幂等、新增 `POST /api/v1/pages/trash`、
    `untrash`、`archive`。
  - `heinote` CLI 新增 `--markdown-file`（自动扫描并去重上传本机图片/附件）、
    `spaces`、`update-page`、`trash`、`untrash`、`archive`、`duplicate`、
    `memo-add/edit --attach`、`upload --page` 与 `set-app --db/--databases`。

## 2026-11-29 · markdown 图片限制与删除端点缺失

- 原因：教训库 168/169。markdown 里写 `![alt]` 导入后变纯文字（markdown-blocks
  无 image 解析）；agent API 无页面/数据库删除端点，误建产物删不掉。
- 修改：`insert_blocks` 说明处补充图片语法不支持、必须先 upload 再 insert_block
  带 file；「写入规则」节首条补充无删除端点、写型操作先小步验证形态再批量。

## 2026-11-29 · 嵌入块形状与嵌入应用 HTML 约束

- 原因：Agent 实际发布带嵌入交互演示的文章时踩了两个已验证的坑。其一，
  `set-app` 流程中 `create-page --parent-id` 已在父页末尾自动生成展开嵌入
  块，Agent 又手动 `insert_page_link` 造成一处内联提及加一处文末悬空块，
  需要删提及、移块两次修复。其二，嵌入 iframe 里 `prefers-color-scheme`
  媒体查询不可靠，按它写的暗色主题在宿主暗色模式下失效，实测改用宿主注入
  的 `data-theme` 属性后正确（模拟宿主注入验证：系统浅色下仍正确渲染暗色）。
- 修改：典型任务表「嵌 HTML 进正文」补充自动嵌入块的说明，「手动插入嵌入块」
  正名为「插入页面链接提及」；ops 一节新增「嵌入块的形状与摆放」，写明
  自动嵌入是标准形状、`insert_page_link` 只产生行内提及、`move_block` 用
  相邻 order 中值摆放、提及的 UTF-16 长度为 1；新增「编写嵌入应用 HTML 的
  约束」一节，覆盖 CSP 自包含、`data-theme` 主题、`window.notes` 桥与本地
  验证方法。依据为 `server/index.ts` 创建子页时的自动嵌入逻辑、
  `server/agent-operations.ts` 的 `insert_page_link` 实现与
  `src/core/artifact.ts` 的 CSP 和主题注入注释。
