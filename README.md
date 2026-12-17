![dsh-git-board](assets/hero-banner.png)

# dsh-git-board

简体中文 | [English](README_EN.md)

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node.js](https://img.shields.io/badge/node-%3E%3D24.9-339933)
![DSH](https://img.shields.io/badge/DSH-%3E%3D0.2.2--rc.1-4d6bfe)

`dsh-git-board` 是面向 DeepSeek Harness（DSH）的可视化 Git 面板插件。运行时显示名为「Git 面板」；npm 包名与 HTTP 路由前缀为 `dsh-git-board`，插件清单 id 为 `dsh-external/dsh-git-board`。插件采用单文件免构建客户端，安装后即可在会话视图页签、DSH 原生右侧栏或 `dsh-better-sidebar` 中完成日常 Git 开发、冲突解决、多仓库管理，以及基于 Shadow Git 的会话级检查点回退。

![三栏仓库工作台](docs/screenshots/workbench.png)

## 特色功能

### 多入口与自适应布局

- 通过依赖注入同时注册到 `dsh-better-sidebar`、DSH 原生右侧栏和会话视图页签（含沉浸式全屏工作台），并可在 DSH 设置页打开「Git 面板」入口；未安装侧栏插件时其余入口照常独立工作。
- 布局按面板自身容器宽度自动选择 `columns` / `stack` / `compact`：宽屏 `columns` 为三栏工作台（分支/工作树树、提交图谱与 Diff / 工作树、变更列表与提交框），窄或高的侧栏切到 `stack` 上下堆叠，极窄栏使用 `compact` 紧凑页签。分隔条可真实拖拽并双击重置，比例按档位分别保存。
- **全部仓库总览**：脏仓库与干净仓库共用同宽自适应换行网格卡片（基准 440px、上限 500px，尾部单卡不拉伸占满整行）。脏仓库卡片内可直接查看文件、暂存、AI 生成提交信息、提交与查看差异，点击卡片进入单仓库视图。

### 完整日常 Git 工作流

- **变更树**：虚拟滚动列表保持固定行高（分组/目录 22px、文件 24px），自动折叠单目录链为紧凑路径；支持分组、多选、批量暂存/取消暂存与撤销，已暂存、未暂存/未跟踪与冲突状态带语义底色区分。
- **分支与 Worktree**：分支创建、切换、重命名、删除与上游设置，Worktree 新增、移除与失效记录清理，标签与远端管理，Stash 存取，以及 Fetch / Pull（合并、变基、仅快进）/ Push。
- **提交图谱与历史**：可视化提交图谱与历史浏览；工具栏提供搜索、排序及范围、分支、用户、日期、路径筛选抽屉，并显示生效筛选计数。
- **Diff 与冲突解决**：双击变更或提交可在面板内联、右侧栏或底栏打开 Diff（并排/统一、自动换行）。合并、变基、cherry-pick、revert 发生冲突时进入内嵌三方冲突编辑器，`ours / theirs` 对比配可折叠 `base`：支持 UTF-8 文本手动编辑（上限 1 MiB）、整份采用任一方、单冲突块与整文件的 AI 辅助建议（仅回填预览，确认后写入并暂存），以及「交给对话解决」；内置继续或中止当前操作入口。
- **AI 生成提交信息**：结合暂存区上下文生成提交信息，支持中文、英文或中英对照；提交框内已填写的草稿会作为参考提示参与润色，并可撤销 AI 替换。未显式配置插件模型时继承当前会话的模型与推理强度。
- **可撤销保护**：覆盖工作区的操作进入 Undo Stack，可按需撤销；丢弃更改、删除分支或 Worktree、强制重置、移除 `.git` 等破坏性操作在执行前弹出确认。提交统一使用 `Ctrl/Cmd + Enter`，避免中文输入法选词回车误触发。

### 会话级检查点与一键回退（Shadow Git）

- **每轮检查点，覆盖非 Git 工作区**：会话每轮记录工作区基线与结束状态，不仅适用于 Git 仓库，也适用于非 Git 普通工作区。当工作区没有 Git 仓库时，面板切换为紧凑型「会话历史」检查点视图，可查看当前会话或同目录全部会话的检查点、存储占用与前后 Diff，执行单文件/整轮恢复、复制补丁、回退或删除；发现 Git 仓库后自动回到完整工作台。
- **Shadow Git 引擎**：每个工作区在 `DSH_HOME/plugin-data/dsh-git-board/rollback/shadow-git/<workspace-hash>.git` 维护独立 bare 仓库，通过显式 `--git-dir` 与 `--work-tree` 驱动，生成去重的 Git 原生快照，不在工作区内创建或触碰 `.git`、index、refs 与 hooks。宿主环境缺少 `git` 时降级为内容寻址的 `file-blobs` 引擎，旧检查点仍可读取与恢复。
- **单文件恢复与「回退到此处」**：每条用户消息的操作栏提供独立的「回退到此处」按钮。整轮回退前从最新一轮倒序核对后续手动改动，发现冲突则拒绝覆盖并列出路径；支持恢复修改、新增、删除及二进制文件。回退会截断目标消息及之后的对话、持久隐藏被回退轮次（刷新后仍保持隐藏），并把目标消息原文填回输入框；若会话截断失败，自动撤销本次文件恢复。
- **保留策略与清理**：默认每个会话保留最新 24 个活跃检查点，超过 30 天的检查点过期，启动及裁剪后节流执行垃圾回收并回收无引用对象；保留上限与过期天数可在设置页调整。DSH 设置页的「Git 面板」入口支持按工作区 / 对话查看占用明细并单独清理，也支持清理过期快照或清空全部快照。
- **非 Git 工作区与仓库生命周期**：非 Git 工作区可一键初始化 Git 仓库（`repoInit`）；「全部仓库」总览页提供带确认的安全移除 `.git` 操作（`repoRemoveGit`），仅移除版本控制元数据，保留工作区文件。

完整机制、保留策略与宿主 API 见 [回退说明](docs/ROLLBACK.md)。

### 输入框状态条与发送到对话

- 在 DSH 对话输入框底栏按实际剩余宽度自适应显示 Git 状态：`wide`（≥ 840px，仓库名、分支与增删统计）、`medium`（≥ 700px，保留仓库名与紧凑改动计数）、`narrow`（保留仓库图标、分支与改动计数，收起仓库名）；极端窄宽下收拢为图标入口，打开带「分支 / 仓库」标签页的选择菜单。
- 支持将提交、分支与 Diff 行段以自描述内容发送到对话输入框，方便直接把代码位置或提交上下文交给 Agent。

### 零构建与安全模型

- **零构建**：浏览器端为单文件 `src/client.js`，无需打包或转译；宿主端为纯 ESM，仅导入 `node:` 内置模块与自身相对模块，无第三方运行时依赖。
- **argv-only Git 执行**：所有 Git 与 Shadow Git 命令均以参数数组执行（`runGit(cwd, argv)`），不拼接 shell 字符串；超时或输出超限时终止子进程树并标记截断。
- **并发写锁**：`src/host/routes.js` 的 `WRITE_METHODS` 是读写属性唯一来源，写方法按规范化仓库路径串行执行（Windows 忽略大小写），同一异步上下文内可重入；Shadow Git 仓库访问与检查点写操作另有按 key 串行队列。
- **HTTP 信任围栏**：宿主在 `/dsh-git-board/api/<method>` 暴露 JSON POST 方法，限制请求体大小，并依据 `Sec-Fetch-Site`、同源与回环来源校验调用方，拒绝非回环跨站请求。
- **路径与数据安全**：仓库相对路径经 `resolveInside` 基于 realpath 校验，阻止 `..`、盘符、前导斜杠、NUL 与符号链接逃逸；宿主写入采用同目录临时文件加原子重命名。不加入遥测，不保存账号、Token 或 SSH 凭据，远端操作复用宿主机现有 Git 配置；检查点与回退数据仅保存在本机 `DSH_HOME/plugin-data/dsh-git-board/rollback`。

<details>
<summary>更多界面预览（三方冲突编辑器 / 全部仓库总览）</summary>

![三方冲突编辑器](docs/screenshots/conflict.png)

![全部仓库总览](docs/screenshots/overview.png)

</details>

## 安装

环境要求：

- DeepSeek Harness `>=0.2.2-rc.1 <0.3.0-0 || >=0.3.0-rc.1 <0.4.0-0`，已安装 `git`；支持 Windows、macOS 与 Linux。
- 从源码运行测试需要 Node.js `>=24.9.0`，插件本身无需安装运行时依赖。
- [`dsh-better-sidebar`](https://www.npmjs.com/package/dsh-better-sidebar) `>=0.12.0` 为可选配套插件；未安装时仍可通过会话视图页签与原生右侧栏使用。

从源码或 Release 安装（仓库根目录即完整插件包，无需编译）：

```sh
git clone https://github.com/GoldenFaucet/dsh-git-board.git
```

也可以直接从 [Releases](https://github.com/GoldenFaucet/dsh-git-board/releases) 下载源码压缩包并解压。完成后在 DSH 中选择「插件 → 添加插件」并指向插件根目录，按提示刷新页面。安装后可在会话顶部视图页签、原生右侧栏「新标签页」菜单、`dsh-better-sidebar` 菜单以及 DSH 设置页找到「Git 面板」。

HTTP 路由挂载在 DSH Web 服务下并沿用其同源/回环信任围栏；远程部署时直接通过浏览器访问 DSH 即可使用，无需额外开放端口。

### 升级说明

0.1.0 起不再兼容旧命名空间，包名、插件标识、路由、浏览器存储键、内部 `board-` 前缀与回退数据目录均统一为 `dsh-git-board`，不再读取旧命名空间下的设置与数据。从旧包名升级时，请在 DSH 插件管理中移除旧插件条目，将新版本安装到独立目录并在插件管理中重新指向，随后刷新页面并从当前目录重新打开面板；首次使用会按新标识初始化设置。修改包名或加载条目后请通过插件管理更新 profile，无需手动编辑 profile 清单。任何对宿主代码的更新都需要重启 DSH 宿主后生效，纯客户端更新刷新页面即可。

### 开发与本地安装

本地开发或调试时，可在 DSH 的本地 profile 中通过 `link:` 方式引用本仓库目录，而无需发布。例如在 profile 的依赖声明中使用相对路径占位：

```json
{
  "dsh-git-board": "link:../dsh-git-board"
}
```

具体 profile 字段以当前 DSH 版本的插件管理方式为准，启用后刷新页面即可。`src/host/` 与 `src/index.js` 的改动需要重启 DSH 宿主生效；仅修改 `src/client.js` 时刷新页面即可生效。仓库根目录即插件包，无需构建步骤。

## 架构与目录结构

浏览器端 `src/client.js` 通过 `POST /dsh-git-board/api/<method>` 调用宿主，响应形如 `{ ok: true, data }` 或 `{ ok: false, error }`。宿主 `http.js` 负责 JSON 传输、方法分发、请求上限与信任围栏；`routes.js` 声明全部方法及其读写属性；`core.js` 将 `WRITE_METHODS` 中的写操作送入按仓库规范路径串行的写队列，只读方法独立执行。功能模块再通过 `git.js` 或 `shadow-git.js` 以参数数组执行 Git 命令。整体设计详见 [架构说明](docs/ARCHITECTURE.md)。

```text
dsh-git-board/
├─ package.json              # 包清单：dsh.bundle.patch、dsh.client、exports、engines
├─ cordis.patch.yml          # 注入唯一的宿主插件行 dsh-git-board
├─ dsh.plugin.json           # DSH 插件元数据（id: dsh-external/dsh-git-board）
├─ icon.svg                  # 插件图标
├─ locale/                   # zh.json / en.json 目录元数据
├─ src/
│  ├─ index.js               # 宿主入口：注册 /dsh-git-board/api，注入可选 llm/sessions 并安装回退钩子
│  ├─ client.js              # 浏览器端全部实现：工作台、输入框状态条、冲突编辑器、各入口注册
│  └─ host/
│     ├─ http.js             # HTTP 传输、JSON 方法分发、请求大小限制与同源/回环信任围栏
│     ├─ routes.js           # ROUTE_META 与 WRITE_METHODS：方法清单及读写属性的单一事实来源
│     ├─ core.js             # 错误与参数校验，仓库写锁 withRepoLock 与 Shadow 锁 withShadowLock
│     ├─ queue.js            # 共享的按 key 串行队列（支持同异步上下文重入与路径规范化）
│     ├─ fs-util.js          # 异步原子写入 writeFileAtomic、路径越界校验 resolveInside
│     ├─ git.js              # argv-only Git 执行器、超时与输出上限、子进程树清理
│     ├─ config.js           # 插件配置项与持久化
│     ├─ read.js             # 仓库状态、变更、分支、历史、Diff 与提交图谱等只读操作
│     ├─ write.js            # 暂存、提交、分支、Worktree、标签、Stash、远端与仓库初始化等写操作
│     ├─ undo.js             # 撤销栈与操作回滚
│     ├─ repos.js            # 工作区扫描、多仓库发现与缓存
│     ├─ commit-message.js   # AI 提交信息生成与会话模型调用
│     ├─ conflict.js         # 三方冲突读取、保存、整份采用、继续/中止与 AI 建议
│     ├─ shadow-git.js       # Shadow Git 引擎：独立 bare 仓库与去重快照
│     ├─ rollback.js         # 检查点与回退的稳定公共出口（barrel）
│     └─ rollback/           # 回退实现拆分：
│                            #   store.js   存储路径、清单、缓存、保留策略与 GC
│                            #   capture.js 内容寻址 blob 与工作区快照捕获
│                            #   diff.js    只读检查点文件列表与补丁生成
│                            #   session.js 轮次生命周期钩子与对话截断
│                            #   restore.js 恢复引擎与 rollbackToPoint 流程
│                            #   query.js   状态、库存、删除/清空与配置查询
├─ docs/                     # ARCHITECTURE.md、ROLLBACK.md、research/ 历史研究笔记、screenshots/
├─ tests/                    # node:test 契约、单元与集成测试（纯 JS）
├─ scripts/                  # 维护者探针与演示仓库生成器（不随 npm 包发布）
└─ .github/                  # CI 与 Issue / PR 模板
```

## 开发与测试

测试仅依赖 Node.js `>=24.9.0` 与内置 `node:test`，无需安装任何第三方依赖。在仓库根目录运行：

```sh
npm test
```

该命令依次运行 `tests/` 下的纯 JS 测试套件：`smoke.mjs`（清单与版本一致性、客户端无构建包装、宿主仅 `node:` 导入与 argv-only 约束、界面静态契约与 Markdown 规范性）、`api.test.mjs`（基于临时仓库的 HTTP API 行为）、`graph.test.mjs`、`repos.test.mjs`、`date-format.test.mjs`、`conflict.test.mjs`、`rollback.test.mjs`、`shadow-git.test.mjs` 与 `host-util.test.mjs`（队列、原子写入、路径校验等宿主公共工具）。无需启动 Cordis 或浏览器即可完成主要验证。

目录约定：

- 所有新测试放在 `tests/` 下并以 `*.test.mjs` 命名，使用 `node:assert/strict`，测试夹具在系统临时目录创建并在结束时清理；`smoke.mjs` 作为静态不变量守护，不依赖运行时环境。
- 浏览器端保持单文件 `src/client.js`，不引入构建产物、打包器或新的运行时依赖；运行时文案字典（中文、英文）键集须保持一致。
- 宿主代码只导入 `node:` 内置模块与自身相对模块；新增会修改仓库状态的方法须同步登记到 `src/host/routes.js` 的 `ROUTE_META` / `WRITE_METHODS`。
- `scripts/` 下的探针仅用于维护者在隔离 DSH 实例中做界面诊断，不属于 CI，也不随包发布。

## 上游致谢与许可

本项目以 MIT 许可发布，详见 [LICENSE](LICENSE)。

本项目基于 [KannaKuron/dsh-ide-git](https://github.com/KannaKuron/dsh-ide-git) 0.42.0（MIT 许可，基线提交 `e74d7f7`）演进构建，保留其版权与许可声明。上游提供的基础能力包括宽屏三栏工作台、提交图谱与历史、暂存/提交/Amend、内联差异、分支/远端/Stash/标签/Worktree 常规管理与撤销栈等；本分支在此基础上新增并重构了多入口自适应布局、全部仓库总览网格、输入框 Git 状态条与发送到对话、内嵌三方冲突编辑器与 AI 辅助、AI 提交信息增强，以及基于 Shadow Git 的会话级检查点与「回退到此处」。本分支新增能力不归为上游已有功能，上游历史也不作为本项目原创内容。

感谢上游作者与 [Lucide Icons](https://github.com/lucide-icons/lucide)（ISC 许可）等第三方项目的贡献，完整的版权、许可与第三方声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

贡献者：GoldenFaucet、Gemini、DeepSeek。

漏洞反馈方式见 [SECURITY.md](SECURITY.md)，参与贡献见 [CONTRIBUTING.md](CONTRIBUTING.md)。
