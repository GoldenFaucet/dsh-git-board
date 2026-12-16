# dsh-git-board

简体中文 | [English](README_EN.md)

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node.js](https://img.shields.io/badge/node-%3E%3D24.9-339933)
![DSH](https://img.shields.io/badge/DSH-%3E%3D0.2.2--rc.1-4d6bfe)

DeepSeek Harness（DSH）的可视化 Git 面板插件，基于 [KannaKuron/dsh-ide-git](https://github.com/KannaKuron/dsh-ide-git)（0.42.0）演进构建。单文件免构建加载，安装后即可在会话页签、原生右侧栏或 `dsh-better-sidebar` 中完成日常 Git 开发、冲突解决、多仓库管理与对话级文件回退。

![三栏仓库工作台](docs/screenshots/workbench.png)

## 特色功能

相比上游 `dsh-ide-git`，`dsh-git-board` 围绕 AI 对话式开发、窄侧栏高频操作与多仓库协作，新增并重构了以下核心能力：

### 精准回退到对话某一处

每条用户消息的操作栏自带「回退到此处」按钮，独立运行，不依赖任何外部对话插件。点击后会从最新一轮倒序校验并恢复工作区文件（支持修改、删除、新增及二进制文件，覆盖前核对后续手动改动），同时截断该消息及之后的对话（刷新后仍保持隐藏）并将原消息填回输入框方便修改重发；若会话截断失败，则自动撤销本次文件恢复。详细机制见 [回退说明](docs/ROLLBACK.md)。

### 内嵌三方冲突编辑器与双模式 AI 辅助

合并、变基、cherry-pick 或 revert 发生冲突时，点击「处理冲突」或双击冲突文件会直接切入主工作区并展开内嵌三方冲突编辑器（不再以全屏弹窗遮挡剩余冲突文件列表），下方变更区自动收拢至 28% 方便随时切换下一个冲突文件，中间分隔条支持自由拖拽。

- 左右双栏对比 `ours / theirs`（配语义底色与选中高亮），`base` 收进可折叠区域按需展开，极窄栏自动切纵向堆叠；
- 编辑器内「AI 建议」与「AI 建议合并」：复用 DSH 当前会话模型与插件模型/推理设置，支持单冲突块（附前后 20 行上下文）与整文件合并建议，自动剥离代码围栏并拦截残留冲突标记，结果仅回填预览，确认无误后才写入磁盘并暂存；
- 一键「交给对话解决」：将冲突文件路径、当前操作与冲突块数直接填入 DSH 对话输入框，由当前会话 Agent 结合完整仓库上下文处理复杂逻辑冲突；
- 内置继续或中止当前 `merge`、`rebase`、`cherry-pick`、`revert` 的操作入口。

### 「全部仓库」总览视图

一屏掌控工作区内所有 Git 仓库的状态。每个有未提交改动的仓库以独立卡片展示，卡片内直接支持查看文件、暂存、AI 写提交信息、提交与查看差异；干净仓库以同宽紧凑卡片收纳，采用自适应换行网格（基准 440px、上限 500px，尾部单卡不拉伸占满整行），点击卡片即可进入单仓库视图。

### 输入框 Git 状态胶囊

在 DSH 对话输入框底栏实时显示当前仓库、分支、领先/落后计数以及改动文件与增删行数，按相邻控件之外实际剩下的空间自适应收缩，不挤压权限、模型与发送按钮；支持直接切换仓库、切换或新建分支，空间极窄时收拢为单个图标打开带「分支 / 仓库」标签页的选择菜单。详见[0.2.0 版本说明](RELEASE_NOTES_v0.2.0.md)。

### 增强的 AI 提交与防误提交体验

- 语言选择与双语对照：提交区与总览卡片同步提供「中文」「英文」复选框，跨面板全局固化记忆；同时勾选时自动生成中英文对照翻译（完整简体中文在前，空一行后附对应英文翻译）；
- 草稿即提示词：在提交框里先写下简短要点或草稿，再点「AI 写提交信息」时，已填文字会自动作为本次生成的参考提示参与润色，同时保留「撤销 AI 替换」随时还原原文；
- 暂存状态一眼分辨：变更列表的「已暂存（淡绿 + 左绿条）」「未暂存 / 未跟踪（淡琥珀）」「冲突（淡红 + 左红条）」均带语义底色区分，减少忘记暂存直接提交的失误；
- 统一右对齐的「修补」「全部暂存」「提交」「提交并推送」操作栏，中文输入法选词回车不误触发提交（统一 `Ctrl/Cmd + Enter`）。

### 面向侧栏重构的交互与布局

- 窄侧栏统一图标导航：顶部工具栏收拢为「工作台（历史与变更，默认上 30% / 下 70%）」「分支与工作树（默认上 70% / 下 30%）」两个合并视图；宽屏三栏（≥ 880px）下分支与工作树同样共用左栏，不再多列挤压提交图谱；
- 全页统一交互模型：变更、历史、分支、标签、提交详情与工作树全部统一为「单击选中、`Shift` 区间多选、`Ctrl/Cmd` 逐项多选、`Ctrl+A` 全选、`Ctrl+C` 复制路径、双击展开差异/详情」；彻底移除右侧遮挡式提交详情抽屉；
- 所有分隔条均支持真实拖拽、拖拽防误选文本与双击重置默认比例；历史工具栏采用按需筛选漏斗抽屉（带生效计数徽标）；宿主机文件操作全量异步化，前端轮询在页面隐藏时自动暂停。

<details>
<summary>更多界面预览（三方冲突编辑器 / 全部仓库总览）</summary>

![三方冲突编辑器](docs/screenshots/conflict.png)

![全部仓库总览](docs/screenshots/overview.png)

</details>

## 基础功能（继承自上游）

完整保留 [KannaKuron/dsh-ide-git](https://github.com/KannaKuron/dsh-ide-git) 已实现的基础 Git 工作台能力：

- 宽屏三栏（分支树、提交图谱、变更与提交）与内联差异查看（支持并排/统一、自动换行及选中行发送到对话）。
- 暂存、取消暂存、丢弃更改、目录分组、多选批量操作、Amend 与提交并推送，以及 Pull 策略选择（合并 / 变基 / 仅快进）。
- 分支、远端、Stash、标签、工作树常规管理与可逆撤销栈。

## 安装

环境要求：DeepSeek Harness `>=0.2.2-rc.1`，本机已安装 `git`。

从源码或 Release 安装（根目录即完整插件包，无需编译）：

```sh
git clone https://github.com/GoldenFaucet/dsh-git-board.git
```

也可以直接从 [Releases](https://github.com/GoldenFaucet/dsh-git-board/releases) 下载源码压缩包解压。完成后在 DSH 中选择「插件 -> 添加插件」并指向仓库根目录。

安装后刷新页面，可在会话顶部视图页签、原生右侧栏「新标签页」菜单，以及 `dsh-better-sidebar` 菜单中找到「Git 面板」。

### 升级说明

0.1.0 起不再兼容旧命名空间，包名、路由、存储键与回退目录均统一为 `dsh-git-board`。首次升级后会按新标识初始化设置。

## 部署环境

- 操作系统：支持 Windows、macOS、Linux（依赖宿主机环境变量中的 `git`）。
- 本机与远程访问：HTTP 路由挂载在 DSH Web 服务下，沿用同源/局域网信任围栏；远程部署时通过浏览器直接访问 DSH 即可使用，无需额外开放端口。
- 宿主机运行：修改 `src/host/` 后需重启 DSH 生效，前端 `src/client.js` 刷新页面即生效。
- 可选配套插件：安装 [`dsh-better-sidebar`](https://www.npmjs.com/package/dsh-better-sidebar) `>=0.12.0` 可在底部工作台或浮动面板打开；未安装时插件仍可独立运行。

## 安全与数据

- 所有 Git 命令均通过参数数组执行，不拼接 shell 字符串。
- 不保存任何账号、Token 或 SSH 凭据，远端操作直接复用宿主机现有 Git 配置。
- 文件回退快照仅保存在本机 `DSH_HOME/plugin-data/dsh-git-board/rollback`，不上传外部服务。漏洞反馈见 [SECURITY.md](SECURITY.md)。

## 开发与测试

从源码运行测试需要 Node.js `>=24.9.0`，无需安装额外依赖：

```sh
npm test
```

架构说明见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)，贡献方式见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 许可与致谢

以 MIT 许可发布，详见 [LICENSE](LICENSE)。

感谢 [KannaKuron/dsh-ide-git](https://github.com/KannaKuron/dsh-ide-git)（0.42.0，MIT）为本项目提供了坚实的功能与架构基础，感谢 [`dsh-better-sidebar`](https://www.npmjs.com/package/dsh-better-sidebar) 提供的统一 UI 审美与侧栏交互规范。部分图标来自 [Lucide Icons](https://github.com/lucide-icons/lucide)（ISC），完整声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

贡献者：GoldenFaucet、Gemini、DeepSeek。

> 本项目为个人业余维护，Issue 与 PR 回复可能不及时，欢迎直接 Fork 按需修改。
