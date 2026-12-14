# dsh-git-board

简体中文 | [English](README_EN.md)

> 面向 DeepSeek Harness 的可视化 Git 面板：把分支、提交历史、工作区变更和冲突解决放在同一个专注的界面里。

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node.js](https://img.shields.io/badge/node-%3E%3D24.9-339933)
![DSH](https://img.shields.io/badge/DSH-%3E%3D0.2.2--rc.1-4d6bfe)

dsh-git-board 是一个运行在 DeepSeek Harness 内的 Git 面板：宽屏下是「分支树｜提交历史｜变更与提交」三栏工作台，窄侧栏下自动改为纵向布局，也可以切换到全部仓库总览快速找到需要处理的仓库。

> **统一标识**：项目名、包名、界面标题、HTTP 路由、浏览器存储键与回退检查点目录全部使用 `dsh-git-board`。0.4.0 起不再兼容旧命名空间，首次安装或升级后会按新标识初始化设置。

## 功能

### 仓库工作台

- **三栏与自适应布局**：宽屏三栏、窄侧栏纵向排列，分隔条可拖动、双击复位；布局按容器实际尺寸选择。
- **分支树**：本地、远程与标签分组，支持收藏、签出、新建、重命名、合并、变基、删除、比较及右键菜单。
- **提交图谱**：彩色 lane 与合并连接线，显示日期、作者、提交主题、本地/远程/标签引用；支持按文本或哈希、分支、用户、日期、路径筛选及升序/降序查看。
- **提交详情与差异**：查看提交文件清单、逐行 diff，并把差异交给右侧栏或内嵌面板打开。
- **变更管理**：暂存、取消暂存、全部暂存/取消、丢弃更改、按目录分组、多选批量操作和选择路径，支持单选、范围选择与拖动框选。
- **提交与 AI 辅助**：填写提交信息、修补提交、提交并推送；AI 写提交信息使用 DSH 当前配置的模型，可由设置关闭。
- **分支与远端操作**：Fetch、Push、Pull、标签、贮藏（Stash）与 Worktree；Pull 可选合并（`--no-rebase`）、变基（`--rebase`）或仅快进（`--ff-only`）。

### 三方冲突编辑器

合并、变基或 Pull 遇到冲突时，在「变更」的冲突分组打开文件：

1. 「逐块合并」并排显示基准 base、当前 ours、传入 theirs。
2. 每个冲突块可采用当前、采用传入、保留双方（两种顺序），或切换到手动编辑完整结果。
3. 保存后写入文件并执行 `git add`；全部冲突解决后可继续或中止原 Git 操作。
4. 二进制、超大或修改/删除类冲突按整份采用 ours / theirs 处理。

Rebase 中 Git 将新基放在索引 stage 2（ours），正在重放的提交放在 stage 3（theirs）；界面标签遵循 Git 的索引阶段。

### 全部仓库总览

- 只需查看当前仓库时保持专注，需要批量巡检时切换到「全部仓库」。
- 每个仓库是一张卡片：仓库名、分支、变更数、文件列表与快速提交。卡片响应式铺排，宽度约 440–500px，不会因为只剩一张就拉满整行。
- 没有未提交更改的仓库显示为同宽的紧凑卡片，仍可一键打开。
- 各卡片的暂存与提交作用于自己的仓库，不改变当前会话绑定的仓库。

### 输入框状态胶囊

- 在会话输入框底栏显示当前仓库、分支、领先/落后和改动数量；不铺底色，不覆盖权限等级。
- 按输入框实际行宽分 wide / medium / narrow 三档：wide ≥ 840px、medium ≥ 700px，其余为 narrow。medium 仍显示仓库名，只有 narrow 收起仓库名并保留仓库图标。

### 每轮文件回退

- 可选集成：与 `dsh-purge` 一起使用时，输入框旁的回退会先恢复该轮实际改动的工作区文件，再回退对话并把原消息放回输入框。
- 每轮在 `turn/start`、`tools/pre-execute`、`turn/end` 阶段记录内容寻址文件快照；恢复前核对文件仍等于该轮结束时的内容，发现后续手工修改会拒绝覆盖并列出冲突文件。
- 快照位于 `DSH_HOME/plugin-data/dsh-git-board/rollback`，默认每会话保留最近 24 份清单。不记录 `.git`、`node_modules`、缓存/构建目录、虚拟环境、临时/备份目录或大于 8 MiB 的单文件。详见 [回退说明](docs/ROLLBACK.md)。

## 环境要求

- DeepSeek Harness，`engines.dsh` 下限 `>=0.2.2-rc.1`。
- 可选：[`dsh-better-sidebar`](https://www.npmjs.com/package/dsh-better-sidebar) `>=0.12.0`，用于底部工作台/浮动面板。未安装时，插件使用 DSH 原生右侧栏和会话视图页签。
- 从源码运行测试需要 Node.js `>=24.9.0`。

## 安装

从 GitHub 克隆或下载本仓库后，在 DSH 中选择 **插件 → 添加插件** 并选中仓库根目录，或使用 DSH 插件管理命令安装本地目录。安装后刷新会话：

- 会话顶部的视图页签出现 **dsh-git-board**；
- 原生右侧栏的「新标签页」菜单出现 **dsh-git-board**；
- 如果安装了 `dsh-better-sidebar`，其右侧栏和底部工作台的 `+` 菜单同样可以选择本面板。

> 仓库根目录就是可安装的插件包，不需要构建步骤。修改 `src/host/` 后需重启 DSH；客户端 `src/client.js` 由 DSH 模块加载器直接加载。

## 开发

```sh
npm test
```

测试使用 Node 内置 test runner，不需要安装依赖或启动浏览器。`tests/smoke.mjs` 是文件级契约与样式约束；其余测试覆盖 HTTP API、图谱、仓库扫描、日期格式、三方冲突及文件回退。集成测试在临时目录创建本地裸仓库作为远端，不会访问网络或修改真实项目。

维护与架构说明见 [AGENTS.md](AGENTS.md)、[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。`scripts/` 中保留了需要运行中 DSH 实例与 Playwright 的交互探针，使用前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 安全与数据

- Git 全部通过参数数组调用，不拼接 shell 字符串。
- HTTP 路由只监听 DSH 本机 Web 服务，并沿用 loopback / 同源信任围栏。
- 冲突写入只允许当前 `git status` 中仍未合并的仓库相对路径；手动保存只接受不超过 1 MiB 的 UTF-8 文本。
- 插件不保存账号、Token 或 SSH 凭据；Push/Pull 使用本机 Git 已有配置。
- 文件回退只在本机保存检查点；AI 写提交信息仅在用户点击按钮时调用 DSH 已配置的模型，并消耗对应额度。

漏洞报告方式见 [SECURITY.md](SECURITY.md)。

## 许可与致谢

本项目以 MIT 许可发布，详见 [LICENSE](LICENSE)。

本项目的 Git 面板基础来自 [KannaKuron/dsh-ide-git](https://github.com/KannaKuron/dsh-ide-git) 0.42.0（MIT）。上游版权归原作者及贡献者所有；dsh-git-board 在此基础上增加了仓库总览与界面重构、三方冲突编辑器、可选 Pull 策略、输入框状态胶囊、每轮文件回退等能力。

输入框与面板使用的部分图标几何来自 [Lucide Icons](https://github.com/lucide-icons/lucide)（ISC），完整声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## 参与贡献

欢迎提交 Issue 和 Pull Request。开始之前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md)；涉及安全问题请按 [SECURITY.md](SECURITY.md) 私下报告。
