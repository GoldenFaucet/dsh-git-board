# 维护说明：dsh-git-board

本仓库是 DeepSeek Harness 的可视化 Git 面板，包名、插件 id、路由与内部标识统一为 **`dsh-git-board`**；侧边栏与顶栏等运行时显示名统一为中文 **`Git 面板`**。内部 CSS、DOM 数据属性与探针环境变量使用 `board-` / `BOARD_` 前缀。新增代码、测试和文档不要重新引入旧项目名或其派生标识。

项目基于 MIT 许可的 [KannaKuron/dsh-ide-git](https://github.com/KannaKuron/dsh-ide-git) 0.42.0，基线提交 `e74d7f7`。保留 `LICENSE` 与 `THIRD_PARTY_NOTICES.md` 中的上游版权和许可声明；不要把本分支新增能力说成上游已有功能，也不要把上游历史说成本项目原创。

## 仓库结构

- `package.json`：`dsh.bundle.patch` 指向 `cordis.patch.yml`，`dsh.client` 声明浏览器注入；版本与 `dsh.plugin.json` 一致。
- `src/index.js`：宿主出入口，注册 `/dsh-git-board/api`、可选 LLM 服务与回退监听。
- `src/host/`：argv 方式的 Git 封装、读写、撤销、仓库扫描、AI 提交信息、HTTP 信任围栏、`conflict.js` 冲突与 `rollback.js` 检查点。
- `src/client.js`：单文件浏览器半，`window.__ModuleLoader__.load` 包装，无构建步骤。通过依赖注入注册到 `dsh-better-sidebar`、DSH 原生右侧栏和会话视图页签。
- `locale/`、`icon.svg`、`dsh.plugin.json`：插件目录元数据。运行时多语言字典在 `src/client.js` 中。
- `docs/`：`ARCHITECTURE.md` 架构、`ROLLBACK.md` 回退说明、`research/` 上游时期的研究笔记（历史参考，不代表当前所有 API）。
- `tests/`：文件契约、HTTP API、图谱、仓库、日期、冲突与回退测试。
- `scripts/`：可选的维护者探针与演示仓库生成器；不随 npm 包发布。

## 必须保持的约定

1. 客户端保持单文件，只 require 宿主基线模块；不引入构建产物、打包器或新的运行时依赖。新增文案沿用既有前缀命名并同步 ZH、EN 及文件内所有语言字典，键集必须一致（其余语言可回退英文）。所有字典的运行时 `title` 均为中文显示名 `Git 面板`，`locale/zh.json` 与 `locale/en.json` 的 meta.title 必须与客户端字典一致；包名、插件 id、路由与存储键仍保持 `dsh-git-board` 不变。
2. 宿主代码只 import `node:` 或自身相对模块；Git 永远通过 `runGit(cwd, argvArray)`，不使用 shell 字符串。
3. 会改仓库的方法必须加入 `src/host/core.js` 的 `WRITE_METHODS`；只读方法不要加。
4. 冲突写入只对当前未合并路径生效；文本手动保存仅限 UTF-8 且不超过 1 MiB，其他冲突走整份采用。实现见 `src/host/conflict.js`。
5. 浮层用面板内 `position:absolute`，不引入 `position:fixed` 菜单；主题消费现有 `--dsw-alias-*`、`--dsw-radius-*` 变量，完整圆胶囊配对 `corner-shape:round`。不加入遥测或凭据存储。
6. 不自动提交、推送、打标签或发布 npm；这些动作只在维护者明确要求时执行。修改后运行 `npm test`；宿主半改动需重启 DSH 宿主才能生效。
7. `package.json` 与 `dsh.plugin.json` 版本保持一致；用户可见变更写入 `CHANGELOG.md` 顶部，最新版本标题格式为 `## vX.Y.Z — YYYY-MM-DD`（测试会检查当前包版本）。
8. 输入框 Git 状态宽度响应基于实际行宽（wide ≥ 840，medium ≥ 700，其余 narrow）。medium 显示仓库名；narrow 收起名称但保留仓库图标、分支与改动计数，权限等级始终保留。行识别要兼容先锁定 `nowrap` 的紧凑工具条（最近的右侧操作 flex 祖先或 `data-dct-row`）。回退功能独立提供：通过 `conversation.chat.user-actions` 注入「回退到此处」按钮，会话截断使用 DSH Session surface replacement，客户端按持久化的隐藏轮次隐藏对话。
9. 面板按自身容器选择 `columns` / `stack` / `compact`，不要按窗口或宿主座位硬编码。`columns` 需要容器宽度 ≥ 880px（或沉浸式会话座），左右栏设为可弹性收缩且中间 `.board-pane-main` 至少保留 360px。变更列表的虚拟滚动高度固定在 `ITEM_HEIGHTS`（group 22 / folder 22 / row 24），历史行高 28px；固定行统一使用 `box-sizing: border-box`，样式调整不得改变这些高度。窄栏默认分栏为 stack 20% / 50%，compact 22% / 50%，样式与 `PANE_DEFAULTS` 必须同步；一次性布局迁移只清理旧的 stack/compact 存储。0.4.0 的完整改名不读取旧命名空间，不要添加隐式回退。
10. 总览卡片必须共用一张自动换行的网格，基准 440px、最大 500px；脏仓库与干净仓库都是同宽卡片，任何尾部单卡不得拉满整行。
11. 发布与对外文档不得包含维护者本机绝对路径、真实 Token、私人会话或仓库截图。探针的 DSH checkout 用 `DSH_CHECKOUT` 环境变量提供，不写死个人路径。

## 发版前检查

1. 更新 `package.json` 与 `dsh.plugin.json` 的版本，并在 `CHANGELOG.md` 顶部记录日期与变更。
2. 运行 `npm test`（当前 218 项，Windows 上 1 项 POSIX shell 夹具按平台跳过）。
3. 如改了宿主代码，重启 DSH 后在隔离实例验证；如改了界面，至少检查宽屏工作台、全部仓库总览和窄右侧栏。修改包名或 loader row id 后，通过插件管理更新 profile，不要手写 profile 清单。
4. 检查 `git diff`，确认没有临时调试标记、个人路径、凭据或未说明的第三方素材；确认 `LICENSE` 与 `THIRD_PARTY_NOTICES.md` 仍完整。
