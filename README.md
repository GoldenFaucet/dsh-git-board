# dsh-git-board

简体中文 | [English](README_EN.md)

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node.js](https://img.shields.io/badge/node-%3E%3D24.9-339933)
![DSH](https://img.shields.io/badge/DSH-%3E%3D0.2.2--rc.1-4d6bfe)

DeepSeek Harness（DSH）的内置 Git 面板插件，基于现有开源项目 [KannaKuron/dsh-ide-git](https://github.com/KannaKuron/dsh-ide-git) 构建。无需构建步骤，安装后即可在会话页签或侧栏中管理分支、提交历史、工作区变更与合并冲突。

![三栏仓库工作台](docs/screenshots/workbench.png)

## 功能

- 仓库工作台：宽屏三栏（分支树、提交图谱、变更与提交），窄侧栏自动切换为纵向布局。
- 变更与提交：支持暂存、取消暂存、丢弃更改、目录分组、多选批量操作、Amend 与提交并推送；支持调用 DSH 当前模型生成提交信息（可在设置中关闭）。
- 分支与远端：支持签出、新建、重命名、合并、变基、删除、比较、Stash、标签、嵌入主内容区标签页的工作树管理，以及可选策略的 Pull（合并 / 变基 / 仅快进）。
- 三方冲突解决：并排对比 base / ours / theirs，支持逐块采纳、手动编辑保存并继续或中止当前 Git 操作。
- 全部仓库总览：一屏查看工作区内所有 Git 仓库的状态，每张卡片可独立暂存和提交。
- 输入框状态胶囊：在对话输入框底栏显示当前仓库、分支、领先/落后与改动数量。
- 每轮文件回退：配合 `dsh-purge` 使用时，回退对话前会先核对并恢复该轮改动的工作区文件，详见 [回退说明](docs/ROLLBACK.md)。

<details>
<summary>更多界面预览（三方冲突编辑器 / 全部仓库总览）</summary>

![三方冲突编辑器](docs/screenshots/conflict.png)

![全部仓库总览](docs/screenshots/overview.png)

</details>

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
- 可选配套插件：安装 [`dsh-better-sidebar`](https://www.npmjs.com/package/dsh-better-sidebar) `>=0.12.0` 可在底部工作台或浮动面板打开；安装 `dsh-purge` 可启用每轮文件回退。未安装时插件仍可独立运行。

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
