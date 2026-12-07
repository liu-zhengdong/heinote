package main

import (
	"fmt"
	"os"
	"sort"
)

type commandSpec struct {
	name         string
	help         string
	requireToken bool
	run          func(c *Client, args []string)
}

var commands = map[string]commandSpec{}

func register(name, help string, requireToken bool, run func(c *Client, args []string)) {
	commands[name] = commandSpec{
		name:         name,
		help:         help,
		requireToken: requireToken,
		run:          run,
	}
}

func init() {
	// ── Search & Pages ──
	register("search", "跨空间搜索页面（个人 + 团队知识库）", true, cmdSearch)
	register("spaces", "列出可见空间（个人空间、共享空间与团队知识库）", true, cmdSpaces)
	register("pages", "列出可见页面（默认轻量摘要，--full 完整对象）", true, cmdPages)
	register("page", "读取页面与块树", true, cmdPage)
	register("markdown", "读取页面正文 Markdown（块树的可读投影）", true, cmdMarkdown)
	register("create-page", "创建文档页或应用页（支持 --markdown-file 自动传图）", true, cmdCreatePage)
	register("update-page", "修改标题或整页替换正文（支持 --markdown-file 自动传图）", true, cmdUpdatePage)
	register("trash", "将页面（含子树）移入回收站", true, cmdTrash)
	register("untrash", "从回收站恢复页面", true, cmdUntrash)
	register("archive", "收纳（归档）或取消收纳页面树", true, cmdArchive)
	register("duplicate", "在原位置复制页面（含子树）", true, cmdDuplicate)
	register("copy", "把页面（含子树）拷贝到个人空间或某个空间", true, cmdCopy)
	register("move", "移动页面（含子树）到指定父页面、数据库或个人顶层", true, cmdMove)
	register("convert", "普通页面与数据库原地互转（database <-> document）", true, cmdConvert)
	register("set-title", "只修改标题，不动正文", true, cmdSetTitle)
	register("append", "在页面末尾追加内容（支持 --markdown-file 自动传图）", true, cmdAppend)
	register("ops", "提交结构化修改（--ops 为 JSON 数组）", true, cmdOps)
	register("versions", "读取页面检查点", true, cmdVersions)
	register("events", "读取页面历史活动事件", true, cmdEvents)
	register("checkpoint", "保存检查点", true, cmdCheckpoint)
	register("version-delete", "删除手动保存的固定版本", true, cmdVersionDelete)
	register("restore", "恢复检查点", true, cmdRestore)
	register("get-app", "读出应用页面源码（draft 优先于 enabled）", true, cmdGetApp)
	register("set-app", "用本地文件更新应用源码或绑定数据源，并启用（--draft-only 只写草稿）", true, cmdSetApp)
	register("enable", "启用应用页面的草稿源码", true, cmdEnable)

	// ── Databases ──
	register("db", "读取数据库、配置和修订", true, cmdDB)
	register("db-query", "只读查询条目", true, cmdDBQuery)
	register("db-create", "创建数据库", true, cmdDBCreate)
	register("db-from-pages", "新建数据库并将已有普通页面聚合移入为有序行", true, cmdDBFromPages)
	register("row-create", "在数据库中创建条目（支持 --markdown-file 自动传图）", true, cmdRowCreate)
	register("row-set", "修改条目标题与属性值", true, cmdRowSet)
	register("row-delete", "将数据库条目移入回收站", true, cmdRowDelete)
	register("db-prop", "新增或修改数据库属性", true, cmdDBProp)
	register("db-view", "新增或修改数据库视图", true, cmdDBView)

	// ── Auth, Config & Raw Files ──
	register("config", "把 HEINOTE_URL / HEINOTE_TOKEN 写入 ~/.config/heinote/env", false, cmdConfig)
	register("auth-request", "申请一条 Agent 令牌（未持凭据时的自举）", false, cmdAuthRequest)
	register("upload", "上传附件字节，返回可引用的 StoredFile JSON", true, cmdUpload)
	register("download", "下载附件字节（--out 写文件，否则输出到 stdout）", true, cmdDownload)

	// ── Memos ──
	register("memos", "列出个人空间闪念流", true, cmdMemos)
	register("memo-add", "记录一条闪念或给卡片追加批注", true, cmdMemoAdd)
	register("memo-tags", "列出闪念多级标签树与置顶标签", true, cmdMemoTags)
	register("memo-edit", "修改闪念正文、附件或置顶状态", true, cmdMemoEdit)
	register("memo-delete", "将闪念移入回收站（--permanent 彻底删除）", true, cmdMemoDelete)
	register("memo-restore", "从回收站恢复闪念", true, cmdMemoRestore)
	register("memo-promote", "将闪念升级为工作区正式文档页", true, cmdMemoPromote)
	register("memo-tag-pin", "设置闪念置顶标签列表（--clear 清空）", true, cmdMemoTagPin)
	register("memo-tag-rename", "全量重命名闪念标签", true, cmdMemoTagRename)
	register("memo-tag-delete", "删除指定闪念标签及子级标签", true, cmdMemoTagDelete)

	// ── Todos ──
	register("todos", "列出个人空间极简待办与完成日志日期树", true, cmdTodos)
	register("todo-add", "创建个人空间极简待办", true, cmdTodoAdd)
	register("todo-edit", "修改极简待办内容、备注、关联页或完成状态", true, cmdTodoEdit)
	register("todo-delete", "将极简待办移入回收站（--permanent 彻底删除）", true, cmdTodoDelete)
	register("todo-restore", "从回收站恢复极简待办", true, cmdTodoRestore)

	// ── Page Chat Room ──
	register("chat-unread", "获取全局页面聊天室未读讨论汇总", true, cmdChatUnread)
	register("chat-list", "读取指定页面聊天室历史消息（支持 --around 定位某条消息上下文）", true, cmdChatList)
	register("chat-send", "在指定页面聊天室发送消息", true, cmdChatSend)
	register("chat-pin", "置顶或取消置顶页面聊天消息", true, cmdChatPin)
	register("chat-delete", "删除页面聊天消息", true, cmdChatDelete)
	register("chat-react", "为页面聊天消息切换表情回应", true, cmdChatReact)
	register("chat-read", "将指定页面聊天室标记为已读", true, cmdChatRead)

	// ── Agent Webhooks ──
	register("webhook", "查看当前令牌的 Webhook 配置摘要（不回显密钥）", true, cmdWebhook)
	register("webhook-set", "注册或更新当前令牌的 Webhook 回调配置", true, cmdWebhookSet)
	register("webhook-delete", "清空当前令牌的 Webhook 配置并停止投递", true, cmdWebhookDelete)
	register("webhook-test", "同步发送一次 ping 测试通知并查看结果", true, cmdWebhookTest)
	register("webhook-deliveries", "查看当前令牌最近的 Webhook 投递记录", true, cmdWebhookDeliveries)

	// ── Bulk Imports ──
	register("import", "分片并发导入本地 Obsidian/Notion 目录或 zip（支持断点续传与指定父页）", true, cmdImport)
	register("imports", "列出当前可见的导入任务与进度", true, cmdImports)
	register("import-status", "查询单个导入会话/任务状态与分片进度", true, cmdImportStatus)
	register("import-cancel", "取消正在上传、排队或解析中的导入任务", true, cmdImportCancel)

	// ── Raw Passthrough & Lifecycle ──
	register("req", "透传任意 /api/v1 请求", true, cmdReq)
	register("version", "查看本地 CLI 版本与服务端版本状态", false, cmdVersion)
	register("self-update", "从当前连接的小黑笔记服务端检查并更新 CLI 到最新版本", false, cmdSelfUpdate)
}

func printUsage() {
	fmt.Fprintf(os.Stderr, "heinote %s — 小黑笔记 HTTP API 命令行工具（零依赖静态二进制，支持自动静默更新）\n\n用法:\n  heinote <command> [args...]\n\n子命令:\n", Version)
	names := make([]string, 0, len(commands))
	for name := range commands {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		fmt.Fprintf(os.Stderr, "  %-20s %s\n", name, commands[name].help)
	}
	fmt.Fprintln(os.Stderr, "\n环境变量:\n  HEINOTE_URL          小黑笔记服务地址（默认 http://localhost:3000）\n  HEINOTE_TOKEN        Agent Bearer 令牌\n  HEINOTE_AUTO_UPDATE  默认开启（设为 0/false 可禁用后台自动静默更新）")
}

func main() {
	cleanupOldBinaryOnStartup()
	if len(os.Args) < 2 {
		printUsage()
		os.Exit(2)
	}
	sub := os.Args[1]
	rest := os.Args[2:]

	if sub == "-h" || sub == "--help" || sub == "help" {
		printUsage()
		return
	}
	if sub == "-v" || sub == "--version" {
		cmdVersion(newClient(false), []string{"--local"})
		return
	}
	// Hidden internal command spawned asynchronously for silent auto-updates.
	if sub == "__bg-update" {
		cmdBgUpdate(rest)
		return
	}

	spec, ok := commands[sub]
	if !ok {
		die(fmt.Sprintf("未知子命令: %s（运行 `heinote --help` 查看全部命令）", sub), 2)
	}
	for _, arg := range rest {
		if arg == "--" {
			break
		}
		if arg == "-h" || arg == "--help" {
			fmt.Fprintf(os.Stderr, "heinote %s — %s\n完整接口与参数说明见 $HEINOTE_URL/api/v1/skill.md\n", spec.name, spec.help)
			return
		}
	}

	client := newClient(spec.requireToken)
	spec.run(client, rest)
}
