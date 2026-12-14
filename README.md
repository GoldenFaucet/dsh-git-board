# dsh-git-board

简体中文 | [English](README_EN.md)

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node.js](https://img.shields.io/badge/node-%3E%3D24.9-339933)
![DSH](https://img.shields.io/badge/DSH-%3E%3D0.2.2--rc.1-4d6bfe)

DeepSeek Harness（DSH）的内置 Git 面板插件，基于现有开源项目 [KannaKuron/dsh-ide-git](https://github.com/KannaKuron/dsh-ide-git) 构建。无需构建步骤，安装后即可在会话页签或侧栏中管理分支、提交历史、工作区变更与合并冲突。

![三栏仓库工作台](docs/screenshots/workbench.png)

## 特色功能

相比上游 `dsh-ide-git`，`dsh-git-board` 围绕高频对话开发与多仓库协作新增并重构了以下核心体验：

- **精准回退到对话某一处**：每条用户消息的操作栏自带「回退到此处」按钮，不依赖外部对话插件。执行时会从最新一轮倒序校验并恢复工作区文件（覆盖修改、删除、新增及二进制文件，并在覆盖前核对后续手动改动），随后截断该消息及之后的对话（刷新后仍保持隐藏）并把原文填回输入框，方便修改重发；若会话截断失败则自动撤销文件恢复。详见 [回退说明](docs/ROLLBACK.md)。
- **「全部仓库」总览视图**：一屏查看工作区内所有 Git 仓库的状态。每个脏仓库以独立卡片展示，可直接在卡片内查看文件、暂存、提交和打开差异；干净仓库以同宽紧凑卡片收纳，自动换行排列。
- **三方冲突编辑器（内嵌主区 + 双模式 AI 辅助）**：直接内嵌在主工作区中（不遮挡变更与冲突列表），左右双栏对比 `ours / theirs` 并可按需展开 `base`；支持逐块采纳、保留双方、手动编辑、单块/整文件「AI 建议合并」（预览确认后才落盘）以及一键「交给对话解决」，并内置继续或中止 `merge`、`rebase`、`cherry-pick`、`revert` 的控制入口。
- **输入框 Git 状态胶囊与 AI 提交增强**：对话输入框底栏实时显示当前仓库、分支、领先/落后计数以及改动文件/行数明细；提交区支持「中文 / 英文」语言勾选（双选自动生成中英文对照翻译、跨面板持久记忆），输入框内已填写的文字也会自动作为 AI 生成参考提示，已暂存/未暂存/冲突分组带语义底色区分。
- **统一图标导航与高密度工作台**：窄侧栏收拢为「历史与变更（上 30% / 下 70%）」「分支与工作树（上 70% / 下 30%）」两个可拖拽合并视图，双击文件或提交在主区原地展开差异与提交详情，彻底告别右侧遮挡抽屉；历史工具栏采用按需筛选漏斗抽屉，并具备中文输入法防误提交（`Ctrl/Cmd + Enter`）、异步 IO 与后台暂停轮询。

<details>
<summary>更多界面预览（三方冲突编辑器 / 全部仓库总览）</summary>

![三方冲突编辑器](docs/screenshots/conflict.png)

![全部仓库总览](docs/screenshots/overview.png)

</details>

## 基础功能（继承自上游）

保留并延续了 [KannaKuron/dsh-ide-git](https://github.com/KannaKuron/dsh-ide-git) 已实现的完整 Git 工作台能力：

- 宽屏三栏（分支树、提交图谱、变更与提交）与窄侧栏纵向自适应布局，支持内联差异查看。
- 暂存、取消暂存、丢弃更改、目录分组、多选批量操作、Amend 与提交并推送，以及调用 DSH 当前模型生成提交信息（可在设置中关闭）。
- 分支与远端常规管理：签出、新建、重命名、合并、变基、删除、比较、Stash 与标签管理。

## 安装

环境要求：DeepSeek Harness `>=0.2.2-rc.1`，本机已安装 `git`。

方式一：通过 npm 安装

```sh
npm install dsh-git-board
```

方式二：从源码目录安装

克隆仓库后，在 DSH 中选择「插件 -> 添加插件」并指向仓库根目录（根目录即完整插件包，无需编译）。

安装后刷新页面，可在会话顶部视图页签、原生右侧栏「新标签页」菜单，以及 `dsh-better-sidebar` 菜单中找到「Git 面板」。

### 升级说明

0.4.0 起不再兼容旧命名空间，包名、路由、存储键与回退目录均统一为 `dsh-git-board`。首次升级后会按新标识初始化设置。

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
