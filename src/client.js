/**
 * dsh-git-board — client half (plain JavaScript, no build step).
 *
 * Registers ONE dsh-better-sidebar tab: an IDE-style Git tool window.
 *
 * Two surfaces, one registration (better-sidebar 0.19.x): the DSH NATIVE right
 * sidebar (narrow, tall) and the plugin's bottom workbench (wide, flat). The
 * panel never asks which one it is in — it measures its container and picks a
 * chrome:
 *
 *   columns  wide and tall enough : repo/branch bar | tree | graph | changes
 *   stack    narrow and tall      : changes over a tabbed history/diff window
 *   compact  very narrow          : changes on top + the same tabbed window
 *
 * Theming: no hard-coded surfaces. Every surface is a --dsw-alias-* token, so
 * transparent themes and background plugins (dsh-any-background) show through,
 * exactly like better-sidebar's own panels do.
 */
window.__ModuleLoader__.load({
  id: 'dsh-git-board',
  factory: (require) => {
    const React = require('react')
    const E = React.createElement
    const Fragment = React.Fragment
    const useState = React.useState
    const useEffect = React.useEffect
    const useMemo = React.useMemo
    const useRef = React.useRef
    const useCallback = React.useCallback
    const useLayoutEffect = React.useLayoutEffect
    const memo = React.memo
    /* Measure-and-derive effects run here for the layout timing (the chrome and
       the rail capacity derive from these numbers — a paint-then-correct cycle
       read as buttons lighting up one by one on every seat switch). Environments
       without a frame loop (the SSR self-check's shims) get the plain effect —
       there is no paint to sync with there, and no server warning either. */
    const useMeasureLayoutEffect = typeof requestAnimationFrame === 'function' ? useLayoutEffect : useEffect
    /* Host-rendering reuse (v0.14): the file-type glyphs and the diff block come
       from the platform seed table, so a plain require always hits — but a host
       that predates the seed entry must degrade to the hand-drawn rows instead
       of throwing at load time. Every consumer checks for null first. */
    let UIPrimitives = null
    try { UIPrimitives = require('@deepseek-ai/dsh-client-ui-primitives') } catch (error) { void error }
    /* The shared lazy Shiki highlighter, bound once (v0.14.1): FileDiff in
       ui-deliverables rides this same hook for its line highlighting. A stable
       module-level reference keeps the LineDiff hook call unconditional. */
    const useCodeHighlighterSeed = UIPrimitives !== null && typeof UIPrimitives.useCodeHighlighter === 'function' ? UIPrimitives.useCodeHighlighter : null
    const languageForPathSeed = UIPrimitives !== null && typeof UIPrimitives.languageForPath === 'function' ? UIPrimitives.languageForPath : null

    /* API base is MOUNT-RELATIVE (no leading slash). dsh 0.1.7 serves the
       shell with <base href="./">, so document.baseURI is the mount the page
       was loaded from — the origin root, or a prefix-stripping proxy's sub-path
       (issue #4). fetch() resolves this relative path against the document
       base, so the panel's calls land on /dsh-git-board/api at the origin root
       and on <mount>/dsh-git-board/api under a sub-path, both matching the route
       the host half registered at its upstream path. An origin-absolute base
       would escape the mount and 404 behind any strict proxy. */
    const API_BASE = 'dsh-git-board/api'
    const TAB_ID = 'dsh-git-board:panel'
    /* ---- checkpoint list: instant cache, LRU and cross-remount memory ----
       Keyed by 'session:' + sessionId or 'repo:' + cwd. Entries are plain
       { checkpoints, storage, at } records so a click on a session heading
       paints immediately and refreshes silently in the background. */
    const CHECKPOINTS_CACHE = new Map()
    const CHECKPOINTS_CACHE_LIMIT = 40
    const CHECKPOINTS_PREFETCH_STALE_MS = 15000
    const CHECKPOINTS_REMEMBER_TTL_MS = 5000
    const EMPTY_SESSIONS_SNAPSHOT = {}
    let rememberedCpNav = null
    /* Runtime context saved by apply(); panels can read services even when a
       seat does not forward props.ctx. */
    let runtimeCtx = null

    function ctxServiceOf(ctx, name) {
      try {
        if (ctx === undefined || ctx === null || typeof ctx.get !== 'function') return undefined
        return ctx.get(name)
      } catch (error) { void error; return undefined }
    }

    function checkpointCacheGet(key) {
      if (typeof key !== 'string' || key === '') return null
      const entry = CHECKPOINTS_CACHE.get(key)
      if (entry === undefined) return null
      /* Touch on read so the oldest untouched key is evicted first. */
      CHECKPOINTS_CACHE.delete(key)
      CHECKPOINTS_CACHE.set(key, entry)
      return entry
    }

    function checkpointCacheSet(key, checkpoints, storage) {
      if (typeof key !== 'string' || key === '' || key === 'session:default' || key === 'repo:undefined' || key === 'repo:') return null
      const entry = {
        checkpoints: Array.isArray(checkpoints) ? checkpoints : [],
        storage: storage !== null && typeof storage === 'object' ? storage : null,
        at: Date.now(),
      }
      CHECKPOINTS_CACHE.delete(key)
      CHECKPOINTS_CACHE.set(key, entry)
      while (CHECKPOINTS_CACHE.size > CHECKPOINTS_CACHE_LIMIT) {
        const oldest = CHECKPOINTS_CACHE.keys().next()
        if (oldest === undefined || oldest.done === true) break
        CHECKPOINTS_CACHE.delete(oldest.value)
      }
      return entry
    }

    function pickActiveCheckpoints(raw) {
      return (Array.isArray(raw) ? raw : []).filter((item) => item && (item.closedAt === undefined || item.closedAt !== null) && !item.rewoundAt && !item.restoredAt)
    }

    function checkpointCacheRemoveItem(sid, cwd, checkpointId, storage, sizeBytes) {
      const keys = []
      if (typeof sid === 'string' && sid !== '' && sid !== 'default') keys.push('session:' + sid)
      if (typeof cwd === 'string' && cwd !== '') keys.push('repo:' + cwd)
      for (const key of keys) {
        const entry = CHECKPOINTS_CACHE.get(key)
        if (entry === undefined) continue
        let nextStorage = entry.storage
        if (storage !== null && typeof storage === 'object') nextStorage = storage
        else if (nextStorage !== null && typeof nextStorage === 'object') {
          nextStorage = Object.assign({}, nextStorage, {
            totalCount: Math.max(0, (typeof nextStorage.totalCount === 'number' ? nextStorage.totalCount : 1) - 1),
            totalBytes: Math.max(0, (typeof nextStorage.totalBytes === 'number' ? nextStorage.totalBytes : 0) - (typeof sizeBytes === 'number' ? sizeBytes : 0)),
          })
        }
        CHECKPOINTS_CACHE.set(key, {
          checkpoints: entry.checkpoints.filter((item) => item && item.id !== checkpointId),
          storage: nextStorage,
          at: entry.at,
        })
      }
    }

    function checkpointCacheForget(sid, cwd) {
      if (typeof sid === 'string' && sid !== '' && sid !== 'default') CHECKPOINTS_CACHE.delete('session:' + sid)
      if (typeof cwd === 'string' && cwd !== '') CHECKPOINTS_CACHE.delete('repo:' + cwd)
    }

    /* Run-length grouping: adjacent checkpoints of one session form a group;
       returning to a session after another one starts a fresh group so the
       rendered headings always follow the reverse-chronological timeline. */
    function groupConsecutiveCheckpoints(items) {
      const list = Array.isArray(items) ? items : []
      const groups = []
      for (const item of list) {
        const sid = item !== null && item !== undefined && typeof item.sessionId === 'string' ? item.sessionId : ''
        const last = groups.length > 0 ? groups[groups.length - 1] : null
        if (last !== null && last.sessionId === sid) {
          last.items.push(item)
        } else {
          const firstId = item !== null && item !== undefined && item.id !== undefined && item.id !== null ? String(item.id) : String(groups.length)
          groups.push({ key: sid + ':' + firstId, sessionId: sid, items: [item] })
        }
      }
      return groups
    }
    /* The bundle's package name: the key the Plugins page uses for a bundle's own
       page and its `plugins.bundle.config` slot. */
    const SETTINGS_BUNDLE = 'dsh-git-board'
    /* The namespace this plugin's dictionaries are published under in the DSH
       locale registry. */
    const LOCALE_NS = 'dsh-git-board'
    const LANE_WIDTH = 14
    /* Hard cap on the drawn lane columns. Lanes beyond the cap collapse into
       the last column: without the cap a branchy repository pushed the graph
       wider than the panel and shoved the subject column out of view. */
    const GRAPH_MAX_LANES = 7
    const LANE_COLORS = ['#4d6bfe', '#e2a03f', '#3fb950', '#d2679b', '#59b0d6', '#b083f0', '#d2694a', '#8a9aa8']
    const AUTO_REFRESH_MS = 12000
    /* The load trace stays invisible through a normal local round-trip and
       only materialises once a phase has outlived this budget. It then polls
       the host's active-git registry once a second: a named command proves
       the wait is inside git, an empty registry proves the plugin/host code
       is the one not answering. */
    const LOAD_TRACE_SLOW_MS = 2000
    const LOAD_TRACE_POLL_MS = 1000
    const LOAD_TRACE_CLOCK_MS = 500
    const LOAD_TRACE_TIMEOUT_MS = 2500
    /* The ceiling on ONE route call (issue #33). It deliberately sits above the
       host's own limits — every git spawn gives up at 30s and the network
       commands (clone / push / pull) at 180s — because those answers are real
       and must reach the caller. What this catches is the case the host can
       never answer at all: a wedged process or a dropped transport. Without it
       the panel waited forever with every spinner already settled. */
    const REQUEST_TIMEOUT_MS = 200000
    const REPO_KEY = 'dsh-git-board.repo.v1'
    /* Manually opened checkouts, per session: the host only scans the
       workspace tree, so these paths ride every `repos` request as
       `extraPaths`. Kept separate from REPO_KEY (the last pick) so clearing
       one never loses the other. */
    const MANUAL_REPO_KEY = 'dsh-git-board.manualRepos.v1'
    const MANUAL_REPO_LIMIT = 8
    const COMPACT_MAX_WIDTH = 400
    /* Three columns need real room: tree + history + changes + gutters must
       leave the commit graph at least PANE_MAIN_MIN_W (360px). Below this the
       panel keeps the stacked chrome instead of squeezing the graph into a
       sliver between two fixed side columns. */
    const COLUMNS_MIN_WIDTH = 880
    /* Branch rows sit one step right of their SECTION header, and each namespace
       folder adds another step. Without the base step the rows started at 8px —
       left of the section title, which reads as "no indentation at all".
       Folder headers use the same formula, so a folder's chevron lines up with the
       icon of a branch on the same level. */
    const BRANCH_INDENT_BASE = 34
    const BRANCH_INDENT_STEP = 14

    /* ============================== i18n ============================== */

    const ZH = {
      'title': 'Git 面板',
      'description': '仓库总览、分支图谱、变更提交与三方冲突解决',
      'repo.label': '仓库',
      'repo.workspace': '工作区',
      'repo.nested': '子仓库',
      'repo.none': '当前工作区不是 Git 仓库',
      'repo.pick': '选择要查看的仓库',
      'repo.filter': '搜索仓库',
      'picker.empty': '没有匹配项',
      'repo.empty': '这个工作区下没有找到 Git 仓库',
      'repo.init': '创建 Git 仓库',
      'repo.initBusy': '创建中…',
      'repo.initHint': '在当前工作区初始化 Git 仓库',
      'repo.initDone': '已在当前工作区创建 Git 仓库',
      'repo.switch': '切换仓库',
        'repo.manual': '手动',
        'repo.manualOpen': '打开其他仓库…',
        'repo.manualPlaceholder': '输入仓库绝对路径',
        'repo.manualAdd': '打开',
      'branch.switch': '切换分支',
      'seg.changes': '变更 {n}',
      'seg.history': '历史',
      'branches.local': '本地',
      'branches.remote': '远程',
      'branches.tags': '标签',
      'branches.head': 'HEAD(当前分支)',
      'branches.favorites': '收藏',
      'branches.starHint': "已收藏",
      'branches.pickHint': '单击选中,双击查看提交历史',
      'branches.headHint': '双击查看当前分支的提交历史',
      'branches.worktree': '已在另一工作区检出',
      'action.stash': '贮藏',
      'action.favorite': '收藏/取消收藏当前分支',
      'action.newTagHere': '在当前提交新建标签...',
      'stash.push': '贮藏当前更改',
      'stash.apply': '应用最近贮藏',
      'stash.drop': '删除最近贮藏',
      'stash.count': '共 {n} 条贮藏',
      'note.noChanges': '没有可显示的变更',
      'note.noBranches': '没有其他分支',
      'branches.filter': '分支或标签',
      'changes.title': '变更',
      'changes.staged': '已暂存',
      'changes.unstaged': '更改',
      'changes.untracked': '未跟踪',
      'changes.conflicted': '冲突',
      'changes.empty': '没有未提交的变更',
      'changes.commitPlaceholder': '提交信息(Ctrl+Enter 提交；已填文字会作为 AI 生成提示)',
      'changes.commit': '提交',
      'changes.amend': '修补',
      'changes.stageAll': '全部暂存',
      'selection.count': '已选 {n} 项',
      'selection.copied': '已复制 {n} 项',
      'selection.copyPaths': '复制路径',
      'selection.clear': '清除选择',
      'action.copyName': '复制名称',
      'menu.copyNamesN': '复制 {n} 个名称',
      'menu.copyHashesN': '复制 {n} 个哈希',
      'menu.copyPathsN': '复制 {n} 个路径',
      'menu.stageN': '暂存 {n} 项',
      'menu.addGitignore': '添加到 .gitignore',
      'menu.stageFolderN': '暂存此文件夹下 {n} 项',
      'menu.unstageFolderN': '取消暂存此文件夹下 {n} 项',
      'menu.discardFolderN': '丢弃此文件夹下 {n} 项更改…',
      'menu.copyFolder': '复制文件夹路径',
      'toast.gitignoreAdded': '已将 {path} 添加到 .gitignore',
      'toast.gitignoreExists': '{path} 已在 .gitignore 中',
      'menu.unstageN': '取消暂存 {n} 项',
      'menu.discardN': '还原 {n} 项…',
      'menu.cherryN': 'Cherry-pick {n} 个提交',
      'menu.deleteLocalN': '删除 {n} 个本地分支…',
      'menu.deleteRemoteN': '删除 {n} 个远程分支…',
      'menu.deleteTagsN': '删除 {n} 个标签…',
      'confirm.deleteRefs': '删除所选引用?本地分支 {b} 个、远程分支 {r} 个、标签 {g} 个。',
      'confirm.discardMany': '还原 {n} 个文件的未提交改动?',
      'confirm.discardManyUntracked': '其中 {m} 个未跟踪文件将被彻底删除。',
      'toast.branchesDeleted': '已删除 {n} 个分支',
      'changes.unstageAll': '全部取消暂存',
      'changes.groupBy': '分组依据',
      'changes.groupFlat': '平铺',
      'changes.groupDir': '按目录',
      'changes.expandAll': '全部展开',
      'changes.foldAll': '全部折叠',
      'changes.showIgnored': '显示忽略的文件',
      'changes.rootDir': '(根目录)',
      'changes.commitAndPush': '提交并推送',
      'action.stage': '暂存',
      'action.unstage': '取消暂存',
      'action.discard': '丢弃更改',
      'action.showDiff': '显示差异',
      'action.copyPath': '复制路径',
      'action.openInSidebar': '在右侧栏打开文件',
      'action.checkout': '签出',
      'action.float': '浮动本页',
      'action.dock': '收回停靠',
      'action.split': '分栏',
      'action.fullscreen': '全屏',
      'action.exitFullscreen': '退出全屏',
      'action.newBranchFrom': '从该分支新建分支...',
      'action.setUpstream': '设置上游…',
      'action.unsetUpstream': '取消上游',
      'action.createLocalBranch': '创建本地分支…',
      'action.newBranchHere': '在此新建分支...',
      'action.rename': '重命名...',
      'action.delete': '删除',
      'action.mergeIntoCurrent': '合并到当前分支',
      'action.rebaseCurrentOnto': '将当前分支变基到此',
      'action.mergeBranchInto': '合并 {branch} 到当前 {current} 分支',
      'action.rebaseBranchOnto': '将当前 {current} 变基到 {branch}',
      'toast.rebaseStarted': '正在把当前 {current} 分支变基到 {branch}…',
      'action.compare': '与当前分支比较',
      'action.update': '拉取',
      'action.push': '推送',
      'action.newTag': '新建标签...',
      'action.cherryPick': '优选(Cherry-Pick)',
      'action.revert': '还原提交',
      'action.resetSoft': '重置到此(保留更改)',
      'action.resetHard': '重置到此(丢弃更改)',
      'action.copyHash': '复制修订号',
      'action.details': '提交详情',
      'action.viewFiles': '查看变更文件',
      'menu.sendToChat': '发送到对话',
      'send.commitText': 'git 提交 {hash}「{subject}」(仓库 {repo})',
      'send.branchText': 'git 分支 {name}(仓库 {repo})',
      'menu.sendDiffLinesToChat': '发送选中行到对话',
      'menu.sendDiffSnippetToChat': '发送选中片段到对话',
      'menu.copyDiffRef': '复制选中引用',
      'send.diffLinesCommit': '{lines}(提交 {hash}「{subject}」@ {branch})',
      'send.diffLinesWorktree': '{lines}(工作区{state})',
      'send.diffStaged': '已暂存',
      'send.diffUnstaged': '未提交',
      'send.diffNewLines': '第 {lines} 行',
      'send.diffOldLines': '第 {lines} 行(旧行号)',
      'history.empty': '这个仓库还没有提交',
      'history.loadMore': '加载更多',
      'history.filter': '文本或哈希',
      'detail.files': '变更文件',
      'detail.back': '返回历史',
      'detail.noFiles': '没有文件变更',
      'diff.empty': '没有可显示的文本差异',
      'pane.diff': '差异视图',
      'pane.resize': '拖动调整{name}尺寸,双击复位,方向键微调',
      'diff.binary': '二进制文件',
      'diff.loading': '正在加载差异...',
      'diff.codeLabel': '差异',
      'diff.wrapLabel': '自动换行',
      'diff.unwrapLabel': '按源列宽显示',
      'diff.copy': '复制',
      'diff.copied': '已复制',
      'toolbar.refresh': '刷新',
      'more.sort': '查看和排序',
      'more.commitGroup': '提交',
      'more.changesGroup': '更改',
      'more.pullpushGroup': '拉取，推送',
      'more.branchGroup': '分支',
      'more.remoteGroup': '远程',
      'more.stashGroup': '存储',
      'more.tagGroup': '标记',
      'more.commitStaged': '提交已暂存文件...',
      'more.commitAll': '全部提交...',
      'more.undoCommit': '撤销上次提交',
      'more.rebaseAbort': '中止变基',
      'more.mergeAbort': '中止合并',
      'more.commitStagedAmend': '提交已暂存文件(修改)...',
      'more.commitAllAmend': '全部提交(修改)...',
      'more.commitStagedSign': '提交已暂存文件(已签收)...',
      'more.commitAllSign': '全部提交(已签收)...',
      'prompt.commitMessage': '提交信息',
      'more.discardAll': '放弃所有更改...',
      'more.sync': '同步(拉取并推送)',
      'more.syncRebase': '同步(变基并推送)',
      'more.pullRebase': '拉取(变基)',
      'more.pullFrom': '从远程拉取',
      'more.pushForce': '推送(强制)...',
      'more.pushTo': '推送到远程',
      'more.fetchAll': '从所有远程抓取',
      'more.deleteRemoteBranch': '删除远程分支...',
      'more.publish': '发布分支...',
      'more.setUpstreamHead': '设置当前分支上游…',
      'more.unsetUpstreamHead': '取消当前分支上游',
      'more.addRemote': '添加远程...',
      'more.removeRemote': '删除远程...',
      'more.stashTracked': '贮藏(仅已跟踪)',
      'more.stashStaged': '贮藏已暂存文件',
      'more.stashApplyPick': '应用贮藏...',
      'more.stashPopPick': '弹出贮藏...',
      'more.stashDropAny': '删除贮藏...',
      'more.stashClear': '删除全部贮藏...',
      'stash.none': '没有可用的贮藏',
      'more.tagDeleteRemote': '删除远程标签...',
      'more.pushTags': '推送标签...',
      'confirm.undoCommit': '撤销上次提交?提交的改动会保留在暂存区。',
      'confirm.discardAll': '放弃全部未暂存与未跟踪的更改?可通过撤回浮窗恢复(冲突文件除外)。',
      'confirm.pushForce': '强制推送会用本地分支覆盖远程(--force-with-lease,他人有新提交时会被拒绝)。继续?',
      'confirm.deleteRemoteBranch': '删除远程 {remote} 上的分支 {branch}?',
      'confirm.remoteRemove': '删除远程 {name}?其跟踪配置一并移除。',
      'confirm.stashClear': '删除全部贮藏?此操作不可撤回。',
      'confirm.pushTags': '推送全部标签到 {remote}?',
      'prompt.remoteName': '远程名称',
      'prompt.remoteUrl': '远程 URL',
      'prompt.deleteRemoteTag': '要删除的远程标签(将推送到 {remote})',
      'toolbar.more': '更多操作',
      'more.sortGit': 'Git 顺序',
      'more.sortPath': '按路径',
      'more.sortName': '按名称',
      'more.sortStatus': '按状态',
      'more.clone': '克隆...',
      'more.stashPop': '弹出最近贮藏',
      'more.deleteTag': '删除标签...',
      'more.gitOutput': '显示 Git 输出',
      'clone.title': '克隆仓库',
      'clone.url': '仓库 URL',
      'clone.dir': '目标目录(绝对路径)',
      'clone.run': '克隆',
      'prompt.deleteTag': '要删除的标签名',
      'gitLog.title': 'Git 输出',
      'gitLog.empty': '暂无 Git 运行记录',
      'toolbar.newBranch': '新建分支',
      'toolbar.fetch': '抓取(Fetch)',
      'toolbar.pull': '拉取(Pull)',
      'toolbar.pullPicked': "拉取选中的 {n} 个分支",
      'toolbar.fetchPicked': "抓取选中的 {n} 个引用",
      'toolbar.pushPicked': "推送选中的 {n} 个分支",
      'toolbar.checkoutPicked': "签出选中的分支",
      'toolbar.deletePicked': "删除选中的 {n} 个引用",
      'toolbar.push': '推送(Push)',
      'toolbar.tree': '分支栏',
      'rail.more': '更多操作',
      'rail.settings': '动作条设置',
      'settings.card.title': 'Git 工具窗口设置',
      'settings.card.desc': '面板放置、动作条按钮、日期格式与 AI 提交信息',
      'settings.placement.title': '面板放置',
      'settings.history.title': '历史列表',
      'changes.stageRequired': '请先暂存要提交的文件',
      'settings.tab.general': '常规与入口',
      'settings.tab.rail': '动作条排序',
      'settings.placement.tab': '在主对话区显示 Git 标签页',
      'settings.composer.title': '输入框 Git 状态',
      'settings.composer.hint': '在输入框工具条显示仓库与分支(可点击切换,与 Git 面板联动);关闭后输入框不再显示。',
      'settings.composer.initGit': '非 Git 对话在输入框显示「创建 Git 仓库」',
      'settings.composer.initGitHint': '默认关闭。开启后，非 Git 工作区也会在输入框工具条显示一键初始化按钮。',
      'composer.repoHint': '切换仓库',
      'composer.branchHint': '切换分支',
      'composer.detached': 'HEAD(游离)',
      'composer.changesHint': '未提交变更数',
      'composer.changedUnit': ' 处改动',
      'composer.fileHint': '新增 {a} · 删除 {d} 个文件',
      'composer.linesHint': '+{ins} −{del} 行',
      'modelRoute.pick': '选择模型',
      'modelRoute.trigger': 'AI 提交信息模型',
      'modelRoute.modelRow': '模型',
      'modelRoute.effortRow': '思考',
      'modelRoute.effortDefault': '跟随默认',
      'modelRoute.empty': '暂无可用模型',
      'composer.behindHint': '远程新提交(可拉取)',
      'composer.aheadHint': '本地待推送提交',
      'composer.inWorktree': '已被其他工作树签出',
      'composer.busy': 'Git 操作进行中…',
      'settings.placement.tabHint': '关闭后仍可从右侧栏或底部面板打开。',
      'settings.placement.immersive': '沉浸模式(占满全高,隐藏输入框)',
      'settings.placement.immersiveHint': '开启后 Git 标签页占满整个会话区高度,输入框自动收起;审批与提问仍会正常显示。',
      'settings.date.label': '日期格式',
      'settings.date.relative': '相对时间 (4h / 22h)',
      'settings.date.absolute': '绝对时间 (11-05 10:42)',
      'settings.diff.placement': '差异打开位置',
      'settings.diff.placementHint': '选择双击文件时差异打开的位置：面板内可用分栏与换行，右侧栏可与文件并排阅读，底部工作台适合宽屏。',
      'settings.diff.placeInline': 'Git 面板内',
      'settings.diff.placeSidebar': '右侧栏',
      'settings.diff.placeDock': '底部工作台',
      'preview.openFile': '打开文件预览',
      'diff.sidebar.open': '在右侧栏打开',
      'diff.sidebar.unavailable': '当前环境没有可用的右侧栏',
      'diff.sidebar.loading': '差异加载完成后才能打开',
      'diff.sidebar.failed': '无法在右侧栏打开这个差异',
      'diff.openFile.unavailable': '当前环境没有能打开文件的右侧栏',
      'diff.openFile.failed': '无法在右侧栏打开这个文件',
      'lf.added': '+{count}',
      'lf.deleted': '-{count}',
      'lf.selectFile': '选择要查看的文件',
      'lf.split': '切换为左右对比',
      'lf.unified': '切换为单栏对比',
      'lf.wrap': '开启自动换行',
      'lf.nowrap': '关闭自动换行',
      'lf.created': '新建的文件',
      'lf.removedFile': '删除的文件',
      'lf.truncated': '只显示前 {count} 行',
      'preview.title': 'Git 预览',
      'preview.hint': '点击文件或提交的「显示差异」,差异会在侧边栏这里打开。',
      'preview.boundary': '预览渲染出错——请重载页面,或反馈这个问题。',
      'settings.rail.title': '动作条',
      'settings.rail.hint': '勾选要显示在动作条上的动作；取消勾选即隐藏。拖动排序请用面板内的「动作条设置」。',
      'settings.rail.loading': '正在加载设置…',
      'settings.rail.unavailable': '当前宿主没有设置服务,请用面板内的「动作条设置」。',
      'settings.commit.title': 'AI 提交信息',
      'settings.commit.model': '使用的模型',
      'settings.commit.modelHint': '留空 = 跟随当前会话(provider/model)',
      'settings.commit.modelFollow': '跟随当前会话',
      'settings.commit.reasoning': '思考强度',
      'settings.commit.reasoningHint': '留空 = 不思考',
      'settings.commit.reasoningDefault': '不思考(默认)',
      'settings.commit.reasoningFollowHint': '跟随会话时固定不思考;选择固定模型后可再选思考强度',
      'settings.commit.prompt': '补充提示词',
      'settings.commit.promptHint': '例如:用 Conventional Commits,subject 用中文,不超过 72 字符',
      'settings.commit.tooLong': '超过 {n} 个字符的部分不会保存',
      'changes.aiWrite': 'AI 写提交信息',
      'changes.aiBusy': '正在生成…',
      'changes.aiQuota': '会消耗你的额度',
      'changes.aiOverwriteTitle': '覆盖当前草稿?',
      'changes.aiOverwriteText': 'AI 生成的内容会替换你已经输入的提交信息(可以撤销)。',
      'changes.aiUndo': '撤销,恢复我的草稿',
      'changes.aiFailed': '生成失败:',
      'changes.aiNotice': '部分变更没有发给模型(已截断或丢弃),信息可能不完整。',
      'changes.aiFixed': '本次用的是设置卡里固定的 {model},不是上面的会话模型。',
      'changes.aiFollow': '改回跟随会话',
      'changes.aiFollowed': '已改回跟随会话模型,直接再点一次「AI 写提交信息」就行。',
      'settings.rail.writeFailed': '设置没写进去,已退回原状态;请重试。',
      'settings.rail.readonly': '当前宿主把配置设为只读,开关不可修改。',
      'rail.settingsHint': '拖动或用箭头调整顺序,眼睛图标控制显示',
      'rail.reset': '恢复默认',
      'rail.up': '上移',
      'rail.down': '下移',
      'rail.show': '显示',
      'rail.hide': '隐藏',
      'action.unavailable': '当前状态不可用',
      'filter.branch': '分支',
      'history.scope': '范围',
      'history.scopeCurrent': '当前分支',
      'history.scopeAll': '全部分支',
      'merge.title': '合并 {branch}',
      'merge.into': '把 {branch} 合并进当前分支',
      'merge.modeDefault': '默认',
      'merge.modeNoFf': '--no-ff',
      'merge.modeSquash': '--squash',
      'merge.modeNoCommit': '--no-commit',
      'merge.hint.default': '能快进时直接快进，不生成合并提交。',
      'merge.hint.noFf': '总是生成一个合并提交，历史里能看出这次合并。',
      'merge.hint.squash': '把 {branch} 的改动合成一个待提交的变更，不保留它的提交历史。',
      'merge.hint.noCommit': '生成合并结果但停在提交前，方便检查或补充改动。',
      'filter.user': '用户',
      'history.me': '我',
      'filter.date': '日期',
      'filter.path': '路径',
      'filter.all': '全部',
      'filter.today': '今天',
      'filter.week': '最近 7 天',
      'filter.month': '最近 30 天',
      'filter.year': '今年',
      'filter.pathPlaceholder': '过滤路径(回车应用)',
      'filter.sortDesc': '新→旧',
      'filter.sortAsc': '旧→新',
      'filter.clear': '清除筛选',
      'filter.none': '没有匹配的提交',
      'toast.undo': '撤回',
      'toast.close': '关闭',
      'toast.branchDeleted': '已删除分支 {name}',
      'toast.stashDropped': '已删除贮藏 {ref}',
      'toast.discarded': '已丢弃 {path} 的更改',
      'toast.discardNoUndo': '已丢弃 {path} 的更改(文件过大或过多,未保留撤回)',
      'toast.restored': '已恢复',
      'toast.sentToChat': '已发送到对话框',
      'toast.sendCopied': '无法发送,已复制到剪贴板',
      'undo.menu': '最近可撤回的操作',
      'undo.empty': '现在没有可撤回的操作',
      'undo.branch': '分支',
      'undo.stash': '贮藏',
      'undo.discard': '丢弃',
      'confirm.typeName': '输入 {name} 以确认',
      'confirm.protected': '{name} 是主分支。删除是不可逆的高风险操作,请输入分支名确认。删除后仍可从浮窗撤回。',
      'discard.untracked.confirm': '删除未跟踪文件 {path}?文件内容会被删除,删除后浮窗里可以撤回。',
      'stashDrop.confirm': '删除贮藏 {ref}?删除后浮窗里可以撤回。',
      'operation.merge': '合并进行中',
      'operation.rebase': '变基进行中',
      'operation.cherry-pick': '优选进行中',
      'operation.revert': '还原进行中',
      'operation.bisect': '二分定位进行中',
      'operation.hint': '该仓库还有一个多步操作没有结束,先完成或中止它再执行分支级操作',
        'worktrees.title': '工作树',
        'worktrees.new': '新建工作树',
        'worktrees.prune': '清理失效记录',
        'worktrees.current': '当前',
        'worktrees.primary': '主工作树',
        'worktrees.locked': '已锁定',
        'worktrees.prunable': '可清理',
        'worktrees.detached': '游离 HEAD',
        'worktrees.open': '在面板中打开',
        'worktrees.remove': '移除工作树',
        'worktrees.removeConfirm': '移除工作树 {path}?',
        'worktrees.removeDirty': '工作树 {path} 还有未提交的改动。强制移除会永久丢弃这些改动,确定?',
        'worktrees.path': '路径',
        'worktrees.branch': '分支',
        'worktrees.newBranch': '新分支',
        'worktrees.existingBranch': '已有分支',
        'worktrees.base': '起点',
        'worktrees.create': '创建',
        'worktrees.empty': '没有工作树',
        'worktrees.pruneConfirm': '清理已在磁盘上消失的工作树记录?',
        'toast.worktreeAdded': '已创建工作树 {path}',
        'toast.worktreeRemoved': '已移除工作树 {path}',
        'toast.worktreePruned': '已清理失效的工作树记录',
      'confirm.title': '确认操作',
      'confirm.cancel': '取消',
      'confirm.ok': '确定',
      'prompt.newBranch': '新分支名(将创建并签出)',
      'prompt.createTracking': '从远程分支创建本地分支',
      'prompt.renameBranch': '重命名分支',
      'prompt.newTag': '新标签名',
      'prompt.fromHead': '当前 HEAD',
      'error.dismiss': '关闭',
      'cx.op.merge': '合并',
      'cx.op.rebase': '变基',
      'cx.op.cherry-pick': '拣选提交',
      'cx.op.revert': '回退提交',
      'cx.op.bisect': '二分查找',
      'cx.op.other': 'Git 操作',
      'cx.title': '解决冲突',
      'cx.subtitle': '三方冲突解决 · {operation}',
      'cx.close': '关闭冲突编辑器',
      'cx.loading': '正在读取基准、当前与传入三个版本…',
      'cx.loadFailed': '读取冲突文件失败',
      'cx.retry': '重试',
      'cx.base': '基准',
      'cx.ours': '当前',
      'cx.theirs': '传入',
      'cx.baseHint': '共同祖先（base）',
      'cx.oursHint': '当前分支 / ours 一侧',
      'cx.theirsHint': '要合并进来的 theirs 一侧',
      'cx.empty': '（空）',
      'cx.mode.hunks': '逐块合并',
      'cx.mode.manual': '手动编辑',
      'cx.regionLabel': '冲突块 {n}',
      'cx.unselected': '尚未选择',
      'cx.acceptOurs': '采用当前',
      'cx.acceptTheirs': '采用传入',
      'cx.acceptBothOursFirst': '双方：当前 → 传入',
      'cx.acceptBothTheirsFirst': '双方：传入 → 当前',
      'cx.choice.ours': '已采用当前',
      'cx.choice.theirs': '已采用传入',
      'cx.choice.both-ot': '已保留双方（当前在前）',
      'cx.choice.both-to': '已保留双方（传入在前）',
      'cx.choice.ai': '已采用 AI 建议',
      'changes.aiLangZh': '中文',
      'changes.aiLangEn': '英文',
      'toolbar.workbench': '工作台（历史与变更）',
      'toolbar.branchesWorktrees': '分支与工作树',
      'cx.aiResolveFile': 'AI 建议合并',
      'cx.aiResolveHunk': 'AI 建议',
      'cx.aiResolving': 'AI 正在生成合并建议…',
      'cx.aiPreview': 'AI 建议结果',
      'cx.sendToChat': '交给对话解决',
      'cx.chatPrompt': '请帮我解决当前仓库（{operation}）中的合并冲突文件 {path}（共 {n} 处冲突），先查看冲突上下文并给出合理的合并修改。',
      'cx.takeOurs': '整份采用当前',
      'cx.takeTheirs': '整份采用传入',
      'cx.takeOursDeleted': '采用当前一侧（删除文件）',
      'cx.takeTheirsDeleted': '采用传入一侧（删除文件）',
      'cx.pendingCount': '还有 {n} 个冲突块没有选定内容。',
      'cx.ready': '所有冲突块都已选定，可以应用并暂存。',
      'cx.applyStage': '应用并标记已解决',
      'cx.saveManual': '保存并标记已解决',
      'cx.manualMarkers': '文本里还留有冲突标记（<<<<<<<、======= 或 >>>>>>>），请先处理。',
      'cx.manualHint': '可直接修改完整结果；保存后会写入文件并 git add。',
      'cx.deleteModify': '这是修改/删除或双方删除冲突，不能逐行合并。整份采用其中一侧；被删除的一侧会把文件删除并标记解决。',
      'cx.binary': '二进制文件不支持文本编辑，只能整份采用当前或传入版本。',
      'cx.tooLarge': '文件较大，已停用逐块编辑器；可以整份采用当前或传入版本。',
      'cx.unsupported': '这个冲突不支持逐块文本合并，请整份采用其中一侧。',
      'cx.saving': '正在写入并暂存…',
      'cx.opPending': '{operation} · 还有 {n} 个冲突文件',
      'cx.opReady': '{operation} · 冲突已全部暂存，可以继续',
      'cx.openConflicts': '处理冲突 ({n})',
      'cx.abort': '中止操作',
      'cx.abortTitle': '中止当前 Git 操作？',
      'cx.abortText': '这会放弃本次冲突处理，把仓库恢复到合并或变基开始前的状态。',
      'cx.continue': '继续{operation}',
      'cx.continueDone': '{operation}已完成。',
      'cx.abortDone': '已中止{operation}。',
      'cx.pull.title': '选择拉取方式',
      'cx.pull.target': '拉取 {target} 到当前分支',
      'cx.pull.mode.merge': '合并',
      'cx.pull.mode.rebase': '变基',
      'cx.pull.mode.ff-only': '仅快进',
      'cx.pull.hint.merge': 'git pull --no-rebase：创建合并提交，保留双方历史；遇到冲突会停下并进入冲突解决流程。',
      'cx.pull.hint.rebase': 'git pull --rebase：把本地提交重放到远端之后，历史更线性；每个提交都可能需要解决冲突。',
      'cx.pull.hint.ff-only': 'git pull --ff-only：只在可以快进时更新，本地与远端分叉时直接停止。',
      'cx.pull.run': '开始拉取',
      'error.pushRejected': '推送被拒绝：远程分支上有你本地没有的提交。请先「同步」（拉取并推送），或拉取合并后再推送。',
      'error.pullDiverged': '本地和远程各有新提交，无法快进。请用「拉取」合并，或改用「拉取(变基)」。',
      'error.pullConflict': '拉取时发生冲突：点开「冲突」里的文件逐块解决，全部暂存后继续当前操作。',
      'error.pullDirty': '拉取会覆盖本地未提交的更改：请先提交或贮藏这些更改。',
      'status.loading': '正在读取...',
      'status.busy': '处理中...',
      'load.slow': '加载较慢',
      'load.repos': '查找仓库',
      'load.fetch': '拉取远程',
      'load.summary': '读取变更',
      'load.stats': '统计增删行',
      'load.branches': '读取分支',
      'load.log': '读取历史',
      'load.git': 'git {command} 已运行 {n}s',
      'load.host': '宿主处理中',
      'load.unresponsive': '宿主无响应',
      'load.copy': '复制诊断',
      'load.copied': '已复制',
      'load.elapsed': '已等待 {n}s',
      'counts.staged': '已暂存 {n}',
      'counts.ignored': '忽略 {n}',
      'counts.unstaged': '更改 {n}',
      'counts.untracked': '未跟踪 {n}',
      'counts.conflicted': '冲突 {n}',
      'push.confirm': '将 {branch} 推送到 {upstream}?',
      'push.confirmMany': "将推送 {n} 个分支:{names}。确定?",
      'delete.confirm': '删除分支 {name}?删除后浮窗里可以撤回(若分支还有未合并提交,会再确认一次)。',
      'delete.unmerged': '分支 {name} 还有未合并(可能也未推送)的提交。删除后只能从浮窗撤回。仍要强制删除吗?',
      'discard.confirm': '丢弃 {path} 的更改?工作区内容会被覆盖,丢弃后浮窗里可以撤回。',
      'resetHard.confirm': '硬重置到 {hash}?未提交的更改会丢失。',
      'resetSoft.confirm': '将 HEAD 重置到 {hash}(保留工作区更改)?',
      'checkoutCommit.confirm': '签出提交 {hash}?(分离头指针)',
      'all.show': '全部仓库',
      'all.back': '当前仓库',
      'all.summary': '{repos} 个仓库 · {changes} 处改动',
      'all.retry': '重试',
      'all.open': '打开仓库',
      'all.removeGit': '删除 Git 仓库',
      'all.removeGitTitle': '删除 Git 仓库（保留工作文件）',
      'all.removeGitBody': '将仅删除「{name}」中的 .git 元数据，不会删除当前目录中的任何工作文件。本地提交历史、分支与暂存记录将被永久清除，无法恢复。',
      'all.removeGitConfirm': '删除 Git 仓库',
      'all.removeGitDone': '已移除「{name}」的 Git 仓库（工作文件已保留）',
      'rollback.toPoint': '回退到此处',
      'rollback.confirm': '回退到此处？',
      'rollback.confirmDetail': '将恢复该消息之前的工作区文件，并移除该消息及之后的对话。',
      'rollback.confirmOk': '确认回退',
      'rollback.cancel': '取消',
      'rollback.busy': '正在回退…',
      'rollback.failed': '回退失败：',
      'checkpoints.tab': '检查点',
      'checkpoints.standaloneTitle': '会话记录',
      'checkpoints.empty': '当前会话还没有对话检查点',
      'checkpoints.noSession': '仅在会话上下文中可用',
      'checkpoints.turn': '第 {n} 轮',
      'checkpoints.filesN': '{n} 个文件',
      'checkpoints.noChanges': '本轮无文件改动',
      'checkpoints.stageTurn': '暂存本轮',
      'checkpoints.stageBusy': '暂存中…',
      'checkpoints.rewind': '回退到此处',
      'checkpoints.rewindBusy': '回退中…',
      'checkpoints.loading': '正在加载…',
      'checkpoints.missing': '已不在工作区',
      'checkpoints.added': '新增',
      'checkpoints.modified': '修改',
      'checkpoints.deleted': '删除',
      'checkpoints.changed': '变更',
      'checkpoints.tabCount': '检查点 {n}',
      'checkpoints.scope.session': '当前会话',
      'checkpoints.scope.repo': '本仓库全部',
      'checkpoints.openSession': '点击跳转到该对话',
      'checkpoints.currentSessionTag': '当前',
      'checkpoints.untitledSession': '未命名会话',
      'checkpoints.groupTurns': '{n} 轮',
      'checkpoints.scope.workspace': '本目录全部',
      'checkpoints.emptyRepo': '本仓库还没有对话检查点',
      'checkpoints.emptyWorkspace': '本目录还没有对话检查点',
      'checkpoints.storageHint': '快照存储占用',
      'checkpoints.engineShadowGit': 'Shadow Git',
      'checkpoints.engineFiles': '文件快照',
      'checkpoints.clear': '清空',
      'checkpoints.clearing': '清理中…',
      'checkpoints.clearConfirmSession': '清空当前会话的全部检查点？此操作不可撤销。',
      'checkpoints.clearConfirmRepo': '清空本仓库的全部检查点？此操作不可撤销。',
      'checkpoints.clearConfirmWorkspace': '清空本目录的全部检查点？此操作不可撤销。',
      'checkpoints.clearConfirm': '确认清空',
      'checkpoints.cleared': '已清理 {n} 个检查点',
      'checkpoints.restoreFiles': '仅恢复文件',
      'checkpoints.restoreBusy': '恢复中…',
      'checkpoints.restoreFile': '恢复',
      'checkpoints.restored': '已恢复 {n} 个文件',
      'checkpoints.copyPatch': '复制 Patch',
      'checkpoints.copyBusy': '复制中…',
      'checkpoints.patchCopied': '已复制 {n} 个文件的 Patch',
      'checkpoints.delete': '删除',
      'checkpoints.deleteBusy': '删除中…',
      'checkpoints.deletedNote': '已删除检查点',
      'checkpoints.rewindOtherSession': '需在对应会话内执行',
      'checkpoints.staged': '已暂存本轮 {n} 个文件',
      'checkpoints.stagedFilled': '已暂存本轮 {n} 个文件，并填入提交信息',
      'checkpoints.stageFailed': '暂存本轮失败：',
      'checkpoints.rewindFailed': '回退失败：',
      'checkpoints.restoreFailed': '恢复检查点失败：',
      'checkpoints.patchFailed': '复制 Patch 失败：',
      'checkpoints.deleteFailed': '删除检查点失败：',
      'checkpoints.clearFailed': '清空检查点失败：',
      'settings.checkpoints.title': '对话检查点管理',
      'settings.checkpoints.loading': '正在读取检查点配置…',
      'settings.checkpoints.storage': '存储目录',
      'settings.checkpoints.copyPath': '复制路径',
      'settings.checkpoints.pathCopied': '已复制存储路径',
      'settings.checkpoints.stats': '快照统计',
      'settings.checkpoints.countN': '{n} 条快照',
      'settings.checkpoints.engine': '存储引擎',
      'settings.checkpoints.engineShadowGit': 'Shadow Git',
      'settings.checkpoints.engineFiles': '文件快照',
      'settings.checkpoints.maxLabel': '每会话最大保留条数',
      'settings.checkpoints.maxHint': '5–100，默认 24',
      'settings.checkpoints.retentionLabel': '自动清理过期天数',
      'settings.checkpoints.retentionHint': '1–365，默认 30',
      'settings.checkpoints.saved': '检查点设置已保存',
      'settings.checkpoints.saveFailed': '保存检查点设置失败：',
      'settings.checkpoints.loadFailed': '读取检查点设置失败：',
      'settings.checkpoints.cleanupExpired': '清理过期快照',
      'settings.checkpoints.clearAll': '清空全部快照',
      'settings.checkpoints.clearAllConfirm': '确认清空全部快照？所有会话的检查点都会被删除，且不可恢复。',
      'settings.checkpoints.confirm': '确认清空',
      'settings.checkpoints.cleared': '已清理 {n} 个检查点',
    }

    const EN = {
      'title': 'Git 面板',
      'description': 'Repository overview, commit graph, staging and three-way conflict resolution',
      'repo.label': 'Repository',
      'repo.workspace': 'workspace',
      'repo.nested': 'nested',
      'repo.none': 'This workspace is not a Git repository',
      'repo.pick': 'Pick a repository to inspect',
      'repo.filter': 'Search repositories',
      'picker.empty': 'No matches',
      'repo.empty': 'No Git repository found in this workspace',
      'repo.init': 'Create Git repository',
      'repo.initBusy': 'Creating…',
      'repo.initHint': 'Initialize a Git repository in this workspace',
      'repo.initDone': 'Git repository created in this workspace',
      'repo.switch': 'Switch repository',
        'repo.manual': 'manual',
        'repo.manualOpen': 'Open another repository…',
        'repo.manualPlaceholder': 'Enter an absolute repository path',
        'repo.manualAdd': 'Open',
      'branch.switch': 'Switch branch',
      'seg.changes': 'Changes {n}',
      'seg.history': 'History',
      'branches.local': 'Local',
      'branches.remote': 'Remote',
      'branches.tags': 'Tags',
      'branches.head': 'HEAD (current branch)',
      'branches.favorites': 'Favorites',
      'branches.starHint': "Favorited",
      'branches.pickHint': 'Click to select, double-click to browse its history',
      'branches.headHint': 'Double-click to browse the current branch\'s history',
      'branches.worktree': 'Checked out in another working tree',
      'action.stash': 'Stash',
      'action.favorite': 'Favorite / unfavorite current branch',
      'action.newTagHere': 'New tag on current commit...',
      'stash.push': 'Stash current changes',
      'stash.apply': 'Apply latest stash',
      'stash.drop': 'Drop latest stash',
      'stash.count': '{n} stash entries',
      'note.noChanges': 'No pending changes',
      'note.noBranches': 'No other branches',
      'branches.filter': 'Branch or tag',
      'changes.title': 'Changes',
      'changes.staged': 'Staged',
      'changes.unstaged': 'Changes',
      'changes.untracked': 'Untracked',
      'changes.conflicted': 'Conflicts',
      'changes.empty': 'No pending changes',
      'changes.commitPlaceholder': 'Commit message (Ctrl+Enter; typed text guides AI generation)',
      'changes.commit': 'Commit',
      'changes.amend': 'Amend',
      'changes.stageAll': 'Stage all',
      'selection.count': '{n} selected',
      'selection.copied': 'Copied {n} item(s)',
      'selection.copyPaths': 'Copy paths',
      'selection.clear': 'Clear selection',
      'action.copyName': 'Copy name',
      'menu.copyNamesN': 'Copy {n} names',
      'menu.copyHashesN': 'Copy {n} hashes',
      'menu.copyPathsN': 'Copy {n} paths',
      'menu.stageN': 'Stage {n} items',
      'menu.addGitignore': 'Add to .gitignore',
      'menu.stageFolderN': 'Stage {n} in this folder',
      'menu.unstageFolderN': 'Unstage {n} in this folder',
      'menu.discardFolderN': 'Discard {n} changes in this folder…',
      'menu.copyFolder': 'Copy folder path',
      'toast.gitignoreAdded': 'Added {path} to .gitignore',
      'toast.gitignoreExists': '{path} is already in .gitignore',
      'menu.unstageN': 'Unstage {n} items',
      'menu.discardN': 'Discard {n} items…',
      'menu.cherryN': 'Cherry-pick {n} commits',
      'menu.deleteLocalN': 'Delete {n} local branches…',
      'menu.deleteRemoteN': 'Delete {n} remote branches…',
      'menu.deleteTagsN': 'Delete {n} tags…',
      'confirm.deleteRefs': 'Delete the selected refs? {b} local, {r} remote, {g} tag(s).',
      'confirm.discardMany': 'Discard uncommitted changes of {n} files?',
      'confirm.discardManyUntracked': '{m} untracked file(s) will be deleted for good.',
      'toast.branchesDeleted': '{n} branch(es) deleted',
      'changes.unstageAll': 'Unstage all',
      'changes.groupBy': 'Group by',
      'changes.groupFlat': 'Flat list',
      'changes.groupDir': 'By directory',
      'changes.expandAll': 'Expand all',
      'changes.foldAll': 'Collapse all',
      'changes.showIgnored': 'Show ignored files',
      'changes.rootDir': '(root)',
      'changes.commitAndPush': 'Commit and push',
      'action.stage': 'Stage',
      'action.unstage': 'Unstage',
      'action.discard': 'Discard changes',
      'action.showDiff': 'Show diff',
      'action.copyPath': 'Copy path',
      'action.openInSidebar': 'Open the file in the right sidebar',
      'action.checkout': 'Checkout',
      'action.float': 'Float this page',
      'action.dock': 'Dock back',
      'action.split': 'Split pane',
      'action.fullscreen': 'Full screen',
      'action.exitFullscreen': 'Exit full screen',
      'action.newBranchFrom': 'New branch from here...',
      'action.setUpstream': 'Set Upstream…',
      'action.unsetUpstream': 'Unset Upstream',
      'action.createLocalBranch': 'Create Local Branch…',
      'action.newBranchHere': 'New branch here...',
      'action.rename': 'Rename...',
      'action.delete': 'Delete',
      'action.mergeIntoCurrent': 'Merge into current branch',
      'action.rebaseCurrentOnto': 'Rebase current branch onto this',
      'action.mergeBranchInto': 'Merge {branch} into {current}',
      'action.rebaseBranchOnto': 'Rebase {current} onto {branch}',
      'toast.rebaseStarted': 'Rebasing {current} onto {branch}…',
      'action.compare': 'Compare with current branch',
      'action.update': 'Pull',
      'action.push': 'Push',
      'action.newTag': 'New tag...',
      'action.cherryPick': 'Cherry-pick',
      'action.revert': 'Revert commit',
      'action.resetSoft': 'Reset here (keep changes)',
      'action.resetHard': 'Reset here (discard changes)',
      'action.copyHash': 'Copy revision number',
      'action.details': 'Commit details',
      'action.viewFiles': 'View changed files',
      'menu.sendToChat': 'Send to chat',
      'send.commitText': 'git commit {hash} "{subject}" (repo {repo})',
      'send.branchText': 'git branch {name} (repo {repo})',
      'menu.sendDiffLinesToChat': 'Send selected lines to chat',
      'menu.sendDiffSnippetToChat': 'Send selected snippet to chat',
      'menu.copyDiffRef': 'Copy the selection reference',
      'send.diffLinesCommit': '{lines} (commit {hash} "{subject}" @ {branch})',
      'send.diffLinesWorktree': '{lines} (worktree, {state})',
      'send.diffStaged': 'staged',
      'send.diffUnstaged': 'uncommitted',
      'send.diffNewLines': 'lines {lines}',
      'send.diffOldLines': 'lines {lines} (old numbering)',
      'history.empty': 'This repository has no commits yet',
      'history.loadMore': 'Load more',
      'history.filter': 'Text or hash',
      'detail.files': 'Changed files',
      'detail.back': 'Back to history',
      'detail.noFiles': 'No file changes',
      'diff.empty': 'No textual diff to show',
      'pane.diff': 'diff view',
      'pane.resize': 'Drag to resize {name}: double-click resets, arrow keys nudge',
      'diff.binary': 'Binary file',
      'diff.loading': 'Loading diff...',
      'diff.codeLabel': 'Diff',
      'diff.wrapLabel': 'Wrap lines',
      'diff.unwrapLabel': 'Keep source columns',
      'diff.copy': 'Copy',
      'diff.copied': 'Copied',
      'toolbar.refresh': 'Refresh',
      'more.sort': 'View & Sort',
      'more.commitGroup': 'Commit',
      'more.changesGroup': 'Changes',
      'more.pullpushGroup': 'Pull, Push',
      'more.branchGroup': 'Branch',
      'more.remoteGroup': 'Remote',
      'more.stashGroup': 'Stash',
      'more.tagGroup': 'Tags',
      'more.commitStaged': 'Commit Staged...',
      'more.commitAll': 'Commit All...',
      'more.undoCommit': 'Undo Last Commit',
      'more.rebaseAbort': 'Abort Rebase',
      'more.mergeAbort': 'Abort Merge',
      'more.commitStagedAmend': 'Commit Staged (Amend)...',
      'more.commitAllAmend': 'Commit All (Amend)...',
      'more.commitStagedSign': 'Commit Staged (Signed Off)...',
      'more.commitAllSign': 'Commit All (Signed Off)...',
      'prompt.commitMessage': 'Commit message',
      'more.discardAll': 'Discard All Changes...',
      'more.sync': 'Sync (Pull then Push)',
      'more.syncRebase': 'Sync (Rebase then Push)',
      'more.pullRebase': 'Pull (Rebase)',
      'more.pullFrom': 'Pull from Remote',
      'more.pushForce': 'Push (Force)...',
      'more.pushTo': 'Push to Remote',
      'more.fetchAll': 'Fetch from All Remotes',
      'more.deleteRemoteBranch': 'Delete Remote Branch...',
      'more.publish': 'Publish Branch...',
      'more.setUpstreamHead': 'Set Upstream for Current Branch…',
      'more.unsetUpstreamHead': 'Unset Upstream of Current Branch',
      'more.addRemote': 'Add Remote...',
      'more.removeRemote': 'Remove Remote...',
      'more.stashTracked': 'Stash (Tracked Only)',
      'more.stashStaged': 'Stash Staged',
      'more.stashApplyPick': 'Apply Stash...',
      'more.stashPopPick': 'Pop Stash...',
      'more.stashDropAny': 'Drop Stash...',
      'more.stashClear': 'Drop All Stashes...',
      'stash.none': 'No stashes available',
      'more.tagDeleteRemote': 'Delete Remote Tag...',
      'more.pushTags': 'Push Tags...',
      'confirm.undoCommit': 'Undo the last commit? Its changes stay staged.',
      'confirm.discardAll': 'Discard ALL unstaged and untracked changes? Recoverable via undo toasts (conflicted files excluded).',
      'confirm.pushForce': 'Force push overwrites the remote with this branch (--force-with-lease refuses when others pushed). Continue?',
      'confirm.deleteRemoteBranch': 'Delete branch {branch} on {remote}?',
      'confirm.remoteRemove': 'Remove remote {name}? Its tracking config goes with it.',
      'confirm.stashClear': 'Drop ALL stashes? This cannot be undone.',
      'confirm.pushTags': 'Push all tags to {remote}?',
      'prompt.remoteName': 'Remote name',
      'prompt.remoteUrl': 'Remote URL',
      'prompt.deleteRemoteTag': 'Remote tag to delete (pushed to {remote})',
      'toolbar.more': 'More actions',
      'more.sortGit': 'Git order',
      'more.sortPath': 'By path',
      'more.sortName': 'By name',
      'more.sortStatus': 'By status',
      'more.clone': 'Clone...',
      'more.stashPop': 'Pop latest stash',
      'more.deleteTag': 'Delete tag...',
      'more.gitOutput': 'Show Git output',
      'clone.title': 'Clone repository',
      'clone.url': 'Repository URL',
      'clone.dir': 'Target directory (absolute path)',
      'clone.run': 'Clone',
      'prompt.deleteTag': 'Tag name to delete',
      'gitLog.title': 'Git output',
      'gitLog.empty': 'No git runs yet',
      'toolbar.newBranch': 'New branch',
      'toolbar.fetch': 'Fetch',
      'toolbar.pull': 'Pull',
      'toolbar.pullPicked': "Pull {n} picked branch(es)",
      'toolbar.fetchPicked': "Fetch {n} picked ref(s)",
      'toolbar.pushPicked': "Push {n} picked branch(es)",
      'toolbar.checkoutPicked': "Check out the picked branch",
      'toolbar.deletePicked': "Delete {n} picked ref(s)",
      'toolbar.push': 'Push',
      'toolbar.tree': 'Branch pane',
      'rail.more': 'More actions',
      'rail.settings': 'Action bar settings',
      'settings.card.title': 'Git tool window settings',
      'settings.card.desc': 'Placement, action rail buttons, date format and AI commit message',
      'settings.placement.title': 'Placement',
      'settings.history.title': 'History list',
      'changes.stageRequired': 'Stage files before committing',
      'settings.tab.general': 'General',
      'settings.tab.rail': 'Action Bar',
      'settings.placement.tab': 'Show the Git tab in the conversation area',
      'settings.composer.title': 'Git status in the input bar',
      'settings.composer.hint': 'Show repository and branch beside the composer tool row — click to switch, synced with the Git panel. Off, the input bar stays clean.',
      'settings.composer.initGit': 'Show "Create Git repository" in non-Git input bar',
      'settings.composer.initGitHint': 'Off by default. When on, non-Git workspaces show a quick git-init button in the composer tool row.',
      'composer.repoHint': 'Switch repository',
      'composer.branchHint': 'Switch branch',
      'composer.detached': 'HEAD (detached)',
      'composer.changesHint': 'Uncommitted changes',
      'composer.changedUnit': ' changed',
      'composer.fileHint': '{a} added · {d} deleted files',
      'composer.linesHint': '+{ins} −{del} lines',
      'modelRoute.pick': 'Pick a model',
      'modelRoute.trigger': 'AI commit message model',
      'modelRoute.modelRow': 'Model',
      'modelRoute.effortRow': 'Reasoning',
      'modelRoute.effortDefault': 'Follow default',
      'modelRoute.empty': 'No models available',
      'composer.behindHint': 'New upstream commits (pullable)',
      'composer.aheadHint': 'Local commits waiting to push',
      'composer.inWorktree': 'Checked out in another worktree',
      'composer.busy': 'Git operation in progress…',
      'settings.placement.tabHint': 'Off, the panel stays reachable from the right sidebar and the bottom panel.',
      'settings.placement.immersive': 'Immersive mode (full height, hidden composer)',
      'settings.placement.immersiveHint': 'On, the Git tab fills the whole conversation area and the composer steps aside; approvals and questions still show.',
      'settings.date.label': 'Date format',
      'settings.date.relative': 'Relative (4h / 22h)',
      'settings.date.absolute': 'Absolute (11-05 10:42)',
      'settings.diff.placement': 'Where diffs open',
      'settings.diff.placementHint': 'Where a double-click opens a diff: inside the panel (with split view and wrap), the right sidebar (read it beside the file), or the bottom workbench (wide screens).',
      'settings.diff.placeInline': 'Inside the Git panel',
      'settings.diff.placeSidebar': 'Right sidebar',
      'settings.diff.placeDock': 'Bottom workbench',
      'preview.openFile': 'Open in the file preview',
      'diff.sidebar.open': 'Open in the right sidebar',
      'diff.sidebar.unavailable': 'No right sidebar is available',
      'diff.sidebar.loading': 'Wait for the diff to finish loading',
      'diff.sidebar.failed': 'Could not open this diff in the right sidebar',
      'diff.openFile.unavailable': 'No right sidebar here can open files',
      'diff.openFile.failed': 'Could not open this file in the right sidebar',
      'lf.added': '+{count}',
      'lf.deleted': '-{count}',
      'lf.selectFile': 'Choose the file to review',
      'lf.split': 'Switch to split view',
      'lf.unified': 'Switch to unified view',
      'lf.wrap': 'Enable line wrap',
      'lf.nowrap': 'Disable line wrap',
      'lf.created': 'Created file',
      'lf.removedFile': 'Deleted file',
      'lf.truncated': 'Showing the first {count} lines',
      'preview.title': 'Git Preview',
      'preview.hint': 'Click “Show diff” on a file or commit — the diff opens here in the sidebar.',
      'preview.boundary': 'The preview failed to render — reload the page, or report an issue.',
      'settings.rail.title': 'Action rail',
      'settings.rail.hint': 'Tick the actions shown on the rail; unticking one hides it. Reorder them in the panel’s “Action rail settings”.',
      'settings.rail.loading': 'Loading settings…',
      'settings.rail.unavailable': 'This host has no settings service; use the in-panel “Action rail settings”.',
      'settings.commit.title': 'AI commit message',
      'settings.commit.model': 'Model',
      'settings.commit.modelHint': 'Empty = follow this session (provider/model)',
      'settings.commit.modelFollow': 'Follow the current session',
      'settings.commit.reasoning': 'Reasoning effort',
      'settings.commit.reasoningHint': 'Empty = no reasoning',
      'settings.commit.reasoningDefault': 'No reasoning (default)',
      'settings.commit.reasoningFollowHint': 'Following the session always uses no reasoning; pick a fixed model to choose an effort',
      'settings.commit.prompt': 'Extra instructions',
      'settings.commit.promptHint': 'e.g. Conventional Commits, Chinese subject, at most 72 characters',
      'settings.commit.tooLong': 'Only the first {n} characters are saved',
      'changes.aiWrite': 'Write with AI',
      'changes.aiBusy': 'Writing…',
      'changes.aiQuota': 'Uses your own quota',
      'changes.aiOverwriteTitle': 'Replace the current draft?',
      'changes.aiOverwriteText': 'The AI text will replace the commit message you typed (you can undo it).',
      'changes.aiUndo': 'Undo, bring my draft back',
      'changes.aiFailed': 'Could not write it:',
      'changes.aiNotice': 'Some changes were not sent to the model (truncated or dropped); the message may be incomplete.',
      'changes.aiFixed': 'This call used the model pinned in the settings card ({model}), not the session model above.',
      'changes.aiFollow': 'Follow the session model',
      'changes.aiFollowed': 'Now following the session model — press the AI button again.',
      'settings.rail.writeFailed': 'The setting did not save; the switch went back. Try again.',
      'settings.rail.readonly': 'This host serves the configuration read-only.',
      'rail.settingsHint': 'Drag or use the arrows to reorder; the eye toggles visibility',
      'rail.reset': 'Restore defaults',
      'rail.up': 'Move up',
      'rail.down': 'Move down',
      'rail.show': 'Show',
      'rail.hide': 'Hide',
      'action.unavailable': 'Not available in the current state',
      'filter.branch': 'Branch',
      'history.scope': 'Scope',
      'history.scopeCurrent': 'Current branch',
      'history.scopeAll': 'All branches',
      'merge.title': 'Merge {branch}',
      'merge.into': 'Merge {branch} into the current branch',
      'merge.modeDefault': 'Default',
      'merge.modeNoFf': '--no-ff',
      'merge.modeSquash': '--squash',
      'merge.modeNoCommit': '--no-commit',
      'merge.hint.default': 'Fast-forwards when possible, without a merge commit.',
      'merge.hint.noFf': 'Always creates a merge commit, so the merge stays visible in history.',
      'merge.hint.squash': 'Combines the changes from {branch} into one staged change, without its commit history.',
      'merge.hint.noCommit': 'Prepares the merge and stops before committing, so you can review or adjust it.',
      'filter.user': 'User',
      'history.me': 'Me',
      'filter.date': 'Date',
      'filter.path': 'Path',
      'filter.all': 'All',
      'filter.today': 'Today',
      'filter.week': 'Last 7 days',
      'filter.month': 'Last 30 days',
      'filter.year': 'This year',
      'filter.pathPlaceholder': 'Filter by path (Enter)',
      'filter.sortDesc': 'Newest first',
      'filter.sortAsc': 'Oldest first',
      'filter.clear': 'Clear filters',
      'filter.none': 'No matching commits',
      'toast.undo': 'Undo',
      'toast.close': 'Close',
      'toast.branchDeleted': 'Deleted branch {name}',
      'toast.stashDropped': 'Dropped stash {ref}',
      'toast.discarded': 'Discarded changes in {path}',
      'toast.discardNoUndo': 'Discarded changes in {path} (too large to keep an undo)',
      'toast.restored': 'Restored',
      'toast.sentToChat': 'Sent to the chat box',
      'toast.sendCopied': 'Could not send — copied to the clipboard instead',
      'undo.menu': 'Recently deleted (undo)',
      'undo.empty': 'Nothing to undo right now',
      'undo.branch': 'Branch',
      'undo.stash': 'Stash',
      'undo.discard': 'Discard',
      'confirm.typeName': 'Type {name} to confirm',
      'confirm.protected': '{name} is a main branch. Deleting it is high risk, so type the branch name to confirm — a toast can still bring it back afterwards.',
      'discard.untracked.confirm': 'Delete the untracked file {path}? Its content is removed — a toast will offer to bring it back.',
      'stashDrop.confirm': 'Drop stash {ref}? A toast will offer to bring it back.',
      'operation.merge': 'Merge in progress',
      'operation.rebase': 'Rebase in progress',
      'operation.cherry-pick': 'Cherry-pick in progress',
      'operation.revert': 'Revert in progress',
      'operation.bisect': 'Bisect in progress',
      'operation.hint': 'This repository still has a multi-step operation open — finish or abort it before branch-level actions',
        'worktrees.title': 'Worktrees',
        'worktrees.new': 'New worktree',
        'worktrees.prune': 'Prune stale entries',
        'worktrees.current': 'Current',
        'worktrees.primary': 'Primary',
        'worktrees.locked': 'Locked',
        'worktrees.prunable': 'Prunable',
        'worktrees.detached': 'Detached HEAD',
        'worktrees.open': 'Open in panel',
        'worktrees.remove': 'Remove worktree',
        'worktrees.removeConfirm': 'Remove worktree {path}?',
        'worktrees.removeDirty': 'Worktree {path} has uncommitted changes. Force removal permanently discards them. Continue?',
        'worktrees.path': 'Path',
        'worktrees.branch': 'Branch',
        'worktrees.newBranch': 'New branch',
        'worktrees.existingBranch': 'Existing branch',
        'worktrees.base': 'Start point',
        'worktrees.create': 'Create',
        'worktrees.empty': 'No worktrees',
        'worktrees.pruneConfirm': 'Prune worktree records whose directories are gone?',
        'toast.worktreeAdded': 'Created worktree {path}',
        'toast.worktreeRemoved': 'Removed worktree {path}',
        'toast.worktreePruned': 'Pruned stale worktree records',
      'confirm.title': 'Confirm',
      'confirm.cancel': 'Cancel',
      'confirm.ok': 'OK',
      'prompt.newBranch': 'New branch name (created and checked out)',
      'prompt.createTracking': 'Create a local branch from the remote one',
      'prompt.renameBranch': 'Rename branch',
      'prompt.newTag': 'New tag name',
      'prompt.fromHead': 'current HEAD',
      'error.dismiss': 'Dismiss',
      'cx.op.merge': 'merge',
      'cx.op.rebase': 'rebase',
      'cx.op.cherry-pick': 'cherry-pick',
      'cx.op.revert': 'revert',
      'cx.op.bisect': 'bisect',
      'cx.op.other': 'Git operation',
      'cx.title': 'Resolve conflicts',
      'cx.subtitle': 'Three-way resolution · {operation}',
      'cx.close': 'Close conflict editor',
      'cx.loading': 'Reading base, ours and theirs versions…',
      'cx.loadFailed': 'Could not read the conflict',
      'cx.retry': 'Retry',
      'cx.base': 'Base',
      'cx.ours': 'Ours',
      'cx.theirs': 'Theirs',
      'cx.baseHint': 'Common ancestor (base)',
      'cx.oursHint': 'Current branch / ours side',
      'cx.theirsHint': 'Incoming / theirs side',
      'cx.empty': '(empty)',
      'cx.mode.hunks': 'By hunk',
      'cx.mode.manual': 'Manual edit',
      'cx.regionLabel': 'Conflict {n}',
      'cx.unselected': 'Not chosen',
      'cx.acceptOurs': 'Accept ours',
      'cx.acceptTheirs': 'Accept theirs',
      'cx.acceptBothOursFirst': 'Both: ours → theirs',
      'cx.acceptBothTheirsFirst': 'Both: theirs → ours',
      'cx.choice.ours': 'Using ours',
      'cx.choice.theirs': 'Using theirs',
      'cx.choice.both-ot': 'Keeping both (ours first)',
      'cx.choice.both-to': 'Keeping both (theirs first)',
      'cx.choice.ai': 'Using AI suggestion',
      'changes.aiLangZh': '中文',
      'changes.aiLangEn': 'EN',
      'toolbar.workbench': 'Workbench (History & Changes)',
      'toolbar.branchesWorktrees': 'Branches & Worktrees',
      'cx.aiResolveFile': 'AI resolve',
      'cx.aiResolveHunk': 'AI suggest',
      'cx.aiResolving': 'Generating AI merge suggestion…',
      'cx.aiPreview': 'AI suggestion',
      'cx.sendToChat': 'Send to chat',
      'cx.chatPrompt': 'Please help resolve the {operation} conflict in {path} ({n} conflict block(s)). Inspect the surrounding context and apply a clean merge.',
      'cx.takeOurs': 'Take entire ours',
      'cx.takeTheirs': 'Take entire theirs',
      'cx.takeOursDeleted': 'Take ours (delete file)',
      'cx.takeTheirsDeleted': 'Take theirs (delete file)',
      'cx.pendingCount': '{n} conflict block(s) still have no choice.',
      'cx.ready': 'Every conflict block has a choice. Ready to apply and stage.',
      'cx.applyStage': 'Apply and mark resolved',
      'cx.saveManual': 'Save and mark resolved',
      'cx.manualMarkers': 'Conflict markers (<<<<<<<, ======= or >>>>>>>) are still present. Remove them first.',
      'cx.manualHint': 'Edit the complete result directly; saving writes the file and runs git add.',
      'cx.deleteModify': 'This is a modify/delete or both-delete conflict, so it cannot be merged line by line. Taking a deleted side removes the file and marks it resolved.',
      'cx.binary': 'Binary files cannot be edited as text. Take the whole ours or theirs version instead.',
      'cx.tooLarge': 'This file is too large for the hunk editor. Take the whole ours or theirs version instead.',
      'cx.unsupported': 'This conflict cannot be text-merged here. Take one whole side instead.',
      'cx.saving': 'Writing and staging…',
      'cx.opPending': '{operation} · {n} conflicted file(s) remaining',
      'cx.opReady': '{operation} · all conflicts staged, ready to continue',
      'cx.openConflicts': 'Resolve conflicts ({n})',
      'cx.abort': 'Abort operation',
      'cx.abortTitle': 'Abort the current Git operation?',
      'cx.abortText': 'This discards the current conflict resolution and restores the pre-merge or pre-rebase state.',
      'cx.continue': 'Continue {operation}',
      'cx.continueDone': '{operation} completed.',
      'cx.abortDone': 'Aborted {operation}.',
      'cx.pull.title': 'Choose pull strategy',
      'cx.pull.target': 'Pull {target} into the current branch',
      'cx.pull.mode.merge': 'Merge',
      'cx.pull.mode.rebase': 'Rebase',
      'cx.pull.mode.ff-only': 'Fast-forward only',
      'cx.pull.hint.merge': 'git pull --no-rebase: creates a merge commit and preserves both histories. Conflicts pause the pull for the resolver.',
      'cx.pull.hint.rebase': 'git pull --rebase: replays local commits on top of the remote branch. Each replayed commit may need conflict resolution.',
      'cx.pull.hint.ff-only': 'git pull --ff-only: updates only when fast-forward is possible and stops when the branches diverged.',
      'cx.pull.run': 'Start pull',
      'error.pushRejected': 'Push rejected: the remote branch has commits you do not have. Sync (pull and push), or pull (merge) and push again.',
      'error.pullDiverged': 'Local and remote have both moved, so a fast-forward is impossible. Pull with merge, or use Pull (Rebase).',
      'error.pullConflict': 'Pull stopped on conflicts: open a file under Conflicts, resolve it, stage the result, then continue the operation.',
      'error.pullDirty': 'Pull would overwrite uncommitted local changes. Commit or stash them first.',
      'status.loading': 'Reading...',
      'status.busy': 'Working...',
      'load.slow': 'Slow load',
      'load.repos': 'Scanning repositories',
      'load.fetch': 'Fetching remote',
      'load.summary': 'Reading changes',
      'load.stats': 'Counting changed lines',
      'load.branches': 'Reading branches',
      'load.log': 'Reading history',
      'load.git': 'git {command} running for {n}s',
      'load.host': 'Host is processing',
      'load.unresponsive': 'Host is not responding',
      'load.copy': 'Copy diagnostics',
      'load.copied': 'Copied',
      'load.elapsed': 'Waiting {n}s',
      'counts.staged': 'Staged {n}',
      'counts.ignored': 'Ignored {n}',
      'counts.unstaged': 'Changes {n}',
      'counts.untracked': 'Untracked {n}',
      'counts.conflicted': 'Conflicts {n}',
      'push.confirm': 'Push {branch} to {upstream}?',
      'push.confirmMany': "Push {n} branch(es): {names}?",
      'delete.confirm': 'Delete branch {name}? A toast will offer to bring it back (unmerged commits get one more confirmation).',
      'delete.unmerged': 'Branch {name} still has commits that are not merged (and may not be pushed). They can only be recovered from the toast. Delete anyway?',
      'discard.confirm': 'Discard changes in {path}? The working-tree content is overwritten — a toast will offer to bring it back.',
      'resetHard.confirm': 'Hard reset to {hash}? Uncommitted changes are lost.',
      'resetSoft.confirm': 'Move HEAD to {hash} (working tree kept)?',
      'checkoutCommit.confirm': 'Check out commit {hash}? (detached HEAD)',
      'all.show': 'All repositories',
      'all.back': 'Current repository',
      'all.summary': '{repos} repositories · {changes} changes',
      'all.retry': 'Retry',
      'all.open': 'Open repository',
      'all.removeGit': 'Remove Git repository',
      'all.removeGitTitle': 'Remove Git repository (keep working files)',
      'all.removeGitBody': 'This removes only the .git metadata in "{name}" and keeps all working files intact. Local commit history, branches and staged state will be permanently lost.',
      'all.removeGitConfirm': 'Remove Git',
      'all.removeGitDone': 'Removed Git repository from "{name}" (working files kept)',
      'rollback.toPoint': 'Undo to this point',
      'rollback.confirm': 'Undo to this point?',
      'rollback.confirmDetail': 'This restores workspace files to before this message and removes this message and everything after it.',
      'rollback.confirmOk': 'Undo',
      'rollback.cancel': 'Cancel',
      'rollback.busy': 'Undoing…',
      'rollback.failed': 'Undo failed: ',
      'checkpoints.tab': 'Checkpoints',
      'checkpoints.standaloneTitle': 'Session History',
      'checkpoints.empty': 'No turn checkpoints for this session yet',
      'checkpoints.noSession': 'Available inside a session',
      'checkpoints.turn': 'Turn {n}',
      'checkpoints.filesN': '{n} files',
      'checkpoints.noChanges': 'No file changes in this turn',
      'checkpoints.stageTurn': 'Stage turn',
      'checkpoints.stageBusy': 'Staging…',
      'checkpoints.rewind': 'Undo to this point',
      'checkpoints.rewindBusy': 'Undoing…',
      'checkpoints.loading': 'Loading…',
      'checkpoints.missing': 'Missing',
      'checkpoints.added': 'Added',
      'checkpoints.modified': 'Modified',
      'checkpoints.deleted': 'Deleted',
      'checkpoints.changed': 'Changed',
      'checkpoints.tabCount': 'Checkpoints {n}',
      'checkpoints.scope.session': 'Current session',
      'checkpoints.scope.repo': 'All in this repo',
      'checkpoints.openSession': 'Open this conversation',
      'checkpoints.currentSessionTag': 'Current',
      'checkpoints.untitledSession': 'Untitled session',
      'checkpoints.groupTurns': '{n} turns',
      'checkpoints.scope.workspace': 'All in this directory',
      'checkpoints.emptyRepo': 'No turn checkpoints in this repository yet',
      'checkpoints.emptyWorkspace': 'No turn checkpoints in this directory yet',
      'checkpoints.storageHint': 'Snapshot storage usage',
      'checkpoints.engineShadowGit': 'Shadow Git',
      'checkpoints.engineFiles': 'File snapshots',
      'checkpoints.clear': 'Clear',
      'checkpoints.clearing': 'Clearing…',
      'checkpoints.clearConfirmSession': 'Clear all checkpoints for this session? This cannot be undone.',
      'checkpoints.clearConfirmRepo': 'Clear all checkpoints in this repository? This cannot be undone.',
      'checkpoints.clearConfirmWorkspace': 'Clear all checkpoints in this directory? This cannot be undone.',
      'checkpoints.clearConfirm': 'Clear now',
      'checkpoints.cleared': 'Removed {n} checkpoints',
      'checkpoints.restoreFiles': 'Restore files only',
      'checkpoints.restoreBusy': 'Restoring…',
      'checkpoints.restoreFile': 'Restore',
      'checkpoints.restored': 'Restored {n} files',
      'checkpoints.copyPatch': 'Copy patch',
      'checkpoints.copyBusy': 'Copying…',
      'checkpoints.patchCopied': 'Copied patch for {n} files',
      'checkpoints.delete': 'Delete',
      'checkpoints.deleteBusy': 'Deleting…',
      'checkpoints.deletedNote': 'Checkpoint deleted',
      'checkpoints.rewindOtherSession': 'Run this from its own session',
      'checkpoints.staged': 'Staged {n} files from this turn',
      'checkpoints.stagedFilled': 'Staged {n} files from this turn and filled the commit message',
      'checkpoints.stageFailed': 'Failed to stage this turn: ',
      'checkpoints.rewindFailed': 'Failed to rewind: ',
      'checkpoints.restoreFailed': 'Failed to restore checkpoint: ',
      'checkpoints.patchFailed': 'Failed to copy patch: ',
      'checkpoints.deleteFailed': 'Failed to delete checkpoint: ',
      'checkpoints.clearFailed': 'Failed to clear checkpoints: ',
      'settings.checkpoints.title': 'Conversation checkpoint management',
      'settings.checkpoints.loading': 'Loading checkpoint settings…',
      'settings.checkpoints.storage': 'Storage directory',
      'settings.checkpoints.copyPath': 'Copy path',
      'settings.checkpoints.pathCopied': 'Storage path copied',
      'settings.checkpoints.stats': 'Snapshot usage',
      'settings.checkpoints.countN': '{n} snapshots',
      'settings.checkpoints.engine': 'Storage engine',
      'settings.checkpoints.engineShadowGit': 'Shadow Git',
      'settings.checkpoints.engineFiles': 'File snapshots',
      'settings.checkpoints.maxLabel': 'Max checkpoints kept per session',
      'settings.checkpoints.maxHint': '5–100, default 24',
      'settings.checkpoints.retentionLabel': 'Auto-cleanup expired after (days)',
      'settings.checkpoints.retentionHint': '1–365, default 30',
      'settings.checkpoints.saved': 'Checkpoint settings saved',
      'settings.checkpoints.saveFailed': 'Failed to save checkpoint settings: ',
      'settings.checkpoints.loadFailed': 'Failed to load checkpoint settings: ',
      'settings.checkpoints.cleanupExpired': 'Clean up expired snapshots',
      'settings.checkpoints.clearAll': 'Clear all snapshots',
      'settings.checkpoints.clearAllConfirm': 'Clear all snapshots? Checkpoints from every session will be deleted permanently.',
      'settings.checkpoints.confirm': 'Clear all',
      'settings.checkpoints.cleared': 'Removed {n} checkpoints',
    }

    /* Additional locale dictionaries (optional). This plugin ships complete
       zh and en dictionaries above; unsupported locales fall back to EN and
       Chinese variants fall back to ZH. */
    const LOCALES = {}

    /* Resolve one locale tag against what this plugin ships: the exact tag,
       then the primary subtag, then English. Chinese is special-cased because
       the traditional variants are shipped while a bare zh-Hant-* is not
       spelled out. */
    function dictionaryFor(active) {
      const raw = active === undefined || active === null || active === '' ? 'en' : String(active)
      const tag = raw.toLowerCase().replace(/_/g, '-')
      const primary = tag.split('-')[0]
      if (primary === 'zh') {
        if (hasOwnKey(LOCALES, tag)) return LOCALES[tag]
        if (tag.indexOf('hant') >= 0 || tag === 'zh-hk' || tag === 'zh-mo' || tag === 'zh-tw') {
          return hasOwnKey(LOCALES, 'zh-hk') ? LOCALES['zh-hk'] : ZH
        }
        return ZH
      }
      if (hasOwnKey(LOCALES, primary)) return LOCALES[primary]
      return EN
    }

    function hasOwnKey(bag, key) {
      return Object.prototype.hasOwnProperty.call(bag, key)
    }

    /* The active locale tag, read fresh every time: DSH's language preference
       switches live (the host-backed preference wins over the browser), so a
       value captured once at activation would keep answering in the language
       that happened to be active when the plugin loaded. */
    function activeLocaleOf(ctx) {
      let active = ''
      try {
        const locale = ctx.get('locale')
        if (locale !== undefined && typeof locale.getSnapshot === 'function') {
          const snapshot = locale.getSnapshot()
          if (snapshot !== null && typeof snapshot === 'object' && typeof snapshot.active === 'string') active = snapshot.active
        }
      } catch (error) { void error }
      if (active === '' && typeof navigator === 'object' && navigator !== null && typeof navigator.language === 'string') active = navigator.language
      return active
    }

    function dictionaryOf(ctx) {
      return dictionaryFor(activeLocaleOf(ctx))
    }

    /* A live lookup: the dictionary is picked per call and cached under the tag
       it was picked for, so a language switch costs one string compare per
       string. Falling back to EN — which is kept key-complete on purpose —
       means an unsupported language shows English, never a raw key. */
    function translatorOf(ctx) {
      let cachedTag = null
      let cachedDict = null
      return (key) => {
        const tag = activeLocaleOf(ctx)
        if (tag !== cachedTag) { cachedTag = tag; cachedDict = dictionaryFor(tag) }
        if (hasOwnKey(cachedDict, key)) return cachedDict[key]
        return hasOwnKey(EN, key) ? EN[key] : key
      }
    }

    function fill(template, values) {
      return template.replace(/\{(\w+)\}/g, (match, key) => {
        const value = values[key]
        return value === undefined ? match : String(value)
      })
    }

    /* Checkpoint storage is reported in bytes; show a short human size in the
       toolbar and the settings block (1.8 MB, 320 KB, …). */
    function formatCheckpointBytes(bytes) {
      const raw = typeof bytes === 'number' && isFinite(bytes) && bytes > 0 ? bytes : 0
      if (raw < 1024) return String(Math.round(raw)) + ' B'
      const units = ['KB', 'MB', 'GB', 'TB']
      let value = raw / 1024
      let unit = 0
      while (value >= 1024 && unit < units.length - 1) {
        value /= 1024
        unit += 1
      }
      return (value >= 10 ? value.toFixed(0) : value.toFixed(1)) + ' ' + units[unit]
    }

    /* ---- multi-select shared helpers (selection episode, issue #13) ---- */

    /* Keyboard shortcuts (Ctrl+C / Del / Ctrl+A / Esc) must never hijack the
       user's own typing or the browser's native copy inside a field. */
    function isTypingTarget(target) {
      if (target === null || target === undefined || (target instanceof Element) === false) return false
      const tag = target.tagName
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable === true
    }

    /* The modifier that toggles selection: Cmd on macOS, Ctrl everywhere else
       (VS Code's list convention). Plain Shift is always the range modifier. */
    function isToggleModifier(event) {
      return event.metaKey === true || event.ctrlKey === true
    }

    /* A branch entry's selection key: the kind prefix keeps the (rare) case of
       a branch and a tag sharing one name from colliding inside one Set. */
    function branchSelKeyOf(entry) {
      const kind = entry.tag === true ? 'tag' : entry.remote === true ? 'remote' : 'local'
      return kind + ':' + entry.name
    }

    /* Remote branches always keep their "<remote>/" prefix so the remote name
       (e.g. "origin") is visible as a folder under the REMOTE section, matching
       standard Git clients and avoiding bare "main" rows that look identical to
       local branches. */
    function remoteTreeStripOf() {
      return ''
    }

    /* Join selected values for the clipboard — one per line, the shape a
       terminal or an editor expects when pasting a list. */
    function clipboardLines(values) {
      return values.join('\n')
    }

    /* Shared frozen-by-convention empty selection: selection Sets are never
       mutated in place, so one instance is safe to hand around. */
    const EMPTY_SELECTION = new Set()
    const EMPTY_CHANGE_FILES = Object.freeze([])
    const EMPTY_FOLDED_DIRS = Object.freeze({})
    const CHANGE_GROUP_KEYS = ['conflicted', 'staged', 'unstaged', 'untracked', 'ignored']

    /* ============================== api ============================== */

    /* ---- remote channel fallback core (pure: tests/smoke.mjs slices this
       block) ---- */
    /* dsh-remote-web-ui's browser channel rewrites only the host's own /api/,
       /sidebar/, /git/ and /pet/ prefixes onto its /remote/ proxy; a
       plugin-owned route like ours is not on that list, so from a paired
       remote client the direct call reaches the harness browser-auth gate and
       comes back 401/403 "forbidden" (issue #9: both sidebar and dock panels
       refused to open remotely). The proxy itself serves any loopback path
       under /remote/<full pathname> with the paired device's credentials, so
       the fallback is to retry the very same request through it — the exact
       URL shape the boot patch produces for the host prefixes ('/remote' +
       the request's full pathname, mount prefix included, query preserved). */
    function remoteFallbackUrl(ofPath) {
      /* Resolve through the SAME base the direct fetch used — document.baseURI
         (which honours <base href>; dsh 0.1.7 mounts the shell with one), so
         the retry lands on the proxy copy of the very URL that was rejected. */
      let resolved = null
      try {
        let base
        if (typeof document === 'object' && document !== null && typeof document.baseURI === 'string' && document.baseURI !== '') {
          base = document.baseURI
        } else if (typeof window === 'object' && window !== null && window.location !== undefined && window.location !== null) {
          base = window.location.href
        }
        if (base !== undefined) resolved = new URL(ofPath, base)
      } catch (error) { resolved = null }
      if (resolved === null) return '/remote/' + String(ofPath).replace(/^\//, '')
      return '/remote' + resolved.pathname + resolved.search
    }

    /* A rejection worth retrying through the remote channel: the auth gate
       answers 401 (unauthenticated) or 403 (forbidden); every other status —
       including this route's own JSON errors, which answer 200/4xx with a
       parsed body — is a real answer, not a transport fence. */
    function isAuthRejection(status) {
      return status === 401 || status === 403
    }

    /* Whether a proxy answer looks like OUR route (a JSON object). With no
       remote-web-ui installed the SPA static fallback serves /remote/<path> as
       '405 Method Not Allowed' with an EMPTY body (issue #20: on a plain-HTTP
       LAN page the panel surfaced a bare 'HTTP 405' instead of the real
       403 refusal). A non-JSON retry therefore proves there is no proxy, and
       the original answer must be what the caller sees. Cloning leaves the
       caller's own body untouched. */
    async function answersJson(response) {
      let body = null
      try { body = await response.clone().json() } catch (error) { return false }
      return body !== null && typeof body === 'object'
    }
    /* ---- end remote channel fallback core ---- */

    /* Sticky remote-channel mode: once the proxy has answered, later calls go
       there directly — otherwise every call from a remote client pays the
       401/403 round trip first. Loopback desktop browsing never trips the
       fallback at all (same-origin requests are always admitted). */
    let viaRemoteChannel = false

    async function request(method, payload) {
      /* Issue #33: a route call that never settles used to strand the panel in
         its loading state forever — every phase already finished, the list
         claiming there is nothing to show. The abort below is a last resort,
         not a racing deadline: it only fires once the host has stopped
         answering entirely (REQUEST_TIMEOUT_MS outlives every host budget).
         The flag tells this real timeout apart from any other rejection. */
      const controller = typeof AbortController === 'function' ? new AbortController() : null
      let timedOut = false
      const timer = controller === null ? null : setTimeout(() => { timedOut = true; controller.abort() }, REQUEST_TIMEOUT_MS)
      const init = {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload === undefined ? {} : payload),
      }
      if (controller !== null) init.signal = controller.signal
      try {
        return await send(method, init)
      } catch (error) {
        if (timedOut === true) {
          const failure = new Error('the host did not answer within ' + String(Math.round(REQUEST_TIMEOUT_MS / 1000)) + 's')
          failure.code = 'timeout'
          throw failure
        }
        throw error
      } finally {
        if (timer !== null) clearTimeout(timer)
      }
    }

    /* The transport half of request(), split out so the timeout above wraps
       the whole exchange — including the remote-channel retry — instead of
       just the first fetch. */
    async function send(method, init) {
      const direct = API_BASE + '/' + method
      let response = null
      if (viaRemoteChannel === true) {
        response = await fetch(remoteFallbackUrl(direct), init)
      } else {
        response = await fetch(direct, init)
        if (isAuthRejection(response.status) === true) {
          /* Off the origin's trust path: try the pairing proxy once. It has to
             answer like our route (a JSON body) to take over: with no
             remote-web-ui installed the SPA fallback serves the retry as 405
             with an empty body, and that non-answer must not outrank the
             ORIGINAL rejection (issue #20). A proxy answer that is itself an
             auth rejection is discarded the same way, so a genuine refusal can
             never be masked. */
          const retried = await fetch(remoteFallbackUrl(direct), init)
          if (isAuthRejection(retried.status) !== true && (await answersJson(retried)) === true) {
            viaRemoteChannel = true
            response = retried
          }
        }
      }
      let body = null
      try { body = await response.json() } catch (error) { void error }
      if (body === null || typeof body !== 'object') throw new Error('HTTP ' + response.status)
      if (body.ok !== true) {
        const error = body.error === undefined || body.error === null ? {} : body.error
        const failure = new Error(typeof error.message === 'string' && error.message !== '' ? error.message : 'HTTP ' + response.status)
        failure.code = typeof error.code === 'string' ? error.code : 'unknown'
        throw failure
      }
      return body.data
    }

    /* ============================== first-paint cache ============================== */

    /* Session-scoped seats (the conversation view, and every sidebar seat that
       follows the active session) REMOUNT their panel on each session switch:
       the slot subtree belongs to the session. Re-running the whole discovery
       (repos scan) + first page (summary / branches / log — three git spawns)
       on every switch made the chrome re-appear piece by piece (reported
       against v0.13.0). Same workspace ⇒ same repository ⇒ the previous paint
       is still essentially correct, so it seeds the states and a background
       refresh lands the fresh data a moment later. Pure functions; the panel
       only ever reads them at effect time and writes after a fetch. */
    /* Two seeds age very differently. The repos scan is the SLOW part (a
       multi-repo workspace walks directories) and its result barely changes,
       so its seed keeps a 10-minute TTL: freshness is the background refresh's
       job — every mount refreshes anyway — the TTL only decides how old a seed
       may be to still paint the first screen. The page seed (summary /
       branches / log) used to expire after 30s, which is exactly the user
       complaint this queue answers ("come back to the panel after a while and
       everything re-loads"): it is a KEEP-WARM QUEUE now — no expiry at all,
       an LRU of three workspaces. Every page in the queue paints instantly no
       matter how long the panel stayed closed; the mount refresh re-proves
       every field silently right after, so freshness never regresses. */
    const PAINT_REPOS_TTL_MS = 600_000
    const PAINT_PAGE_KEEP_WARM = 3
    const paintRepos = new Map()   /* cwd -> { at, data } */
    const paintPage = new Map()    /* repoRoot -> { at, summary, branches, commits, hasMore } */
    const paintRoot = new Map()    /* cwd -> last repoRoot the user was looking at */

    /* The seed also survives a FULL PAGE RELOAD: sessionStorage holds the same
       maps for the lifetime of the tab, so reloading the page (the other way
       users "come back") paints from the seed instead of re-running the slow
       discovery. Hydrate runs once, lazily before the first read; every write
       mirrors the in-memory state back. All of it is best-effort: private
       mode, quota errors and corrupted payloads degrade to "no seed", never to
       an error — and never to a rollback of live state (seeding still only
       fills cold state, see the panel side below). */
    const PAINT_KEY = 'dsh-git-board.paint.v1'
    let paintHydrated = false

    function hydratePaint() {
      if (paintHydrated === true) return
      paintHydrated = true
      let parsed = null
      try {
        const raw = window.sessionStorage.getItem(PAINT_KEY)
        if (typeof raw === 'string' && raw !== '') parsed = JSON.parse(raw)
      } catch (error) { void error; return }
      if (parsed === null || typeof parsed !== 'object') return
      /* Entries already in memory stay untouched: a write that happened before
         the first read is always fresher than what the storage holds. */
      const feed = (map, stored) => {
        if (stored === null || typeof stored !== 'object') return
        let count = 0
        for (const key of Object.keys(stored)) {
          const entry = stored[key]
          if (map.has(key) || entry === null || typeof entry !== 'object' || typeof entry.at !== 'number') continue
          if (count >= 16) break
          map.set(key, entry)
          count += 1
        }
      }
      feed(paintRepos, parsed.repos)
      feed(paintPage, parsed.page)
      /* The queue cap applies to restored pages too: storage may hold more
         than the live queue does (an older build wrote 16), trim to the same
         three — restored insertion order mirrors the order that was in
         memory, so the survivors are the most recent pages. */
      while (paintPage.size > PAINT_PAGE_KEEP_WARM) {
        paintPage.delete(paintPage.keys().next().value)
      }
    }

    function persistPaint() {
      try {
        const pack = (map) => {
          const out = {}
          for (const [key, entry] of map) out[key] = entry
          return out
        }
        window.sessionStorage.setItem(PAINT_KEY, JSON.stringify({ repos: pack(paintRepos), page: pack(paintPage) }))
      } catch (error) { void error }
    }

    function readPaintRepos(cwd) {
      hydratePaint()
      const entry = paintRepos.get(cwd)
      if (entry === undefined || Date.now() - entry.at > PAINT_REPOS_TTL_MS) return undefined
      return entry.data
    }

    function writePaintRepos(cwd, data) {
      paintRepos.set(cwd, { at: Date.now(), data: data })
      if (paintRepos.size > 16) paintRepos.delete(paintRepos.keys().next().value)
      persistPaint()
    }

    function clearPaintRepos(cwd) {
      if (typeof cwd === 'string' && cwd !== '') paintRepos.delete(cwd)
      else paintRepos.clear()
      persistPaint()
    }

    function readPaintPage(repoRoot) {
      hydratePaint()
      const entry = paintPage.get(repoRoot)
      if (entry === undefined) return undefined
      /* A read is a USE: re-insert at the tail so eviction tracks what the
         user actually visits, not which page happened to be written last. */
      paintPage.delete(repoRoot)
      paintPage.set(repoRoot, entry)
      return entry
    }

    function writePaintPage(repoRoot, page) {
      paintPage.set(repoRoot, Object.assign({ at: Date.now() }, page))
      /* The keep-warm queue cap: three workspaces stay painted, the fourth
         evicts the least-recently-used one. Pure LRU over insertion order —
         reads re-tail themselves (readPaintPage), so the survivor set is the
         three repo pages the user actually keeps coming back to. */
      while (paintPage.size > PAINT_PAGE_KEEP_WARM) {
        const oldest = paintPage.keys().next().value
        paintPage.delete(oldest)
      }
      persistPaint()
    }

    function rememberPaintRoot(cwd, repoRoot) {
      if (typeof cwd === 'string' && cwd !== '' && repoRoot !== null) {
        paintRoot.delete(cwd)
        paintRoot.set(cwd, repoRoot)
        while (paintRoot.size > 64) paintRoot.delete(paintRoot.keys().next().value)
      }
    }

    function readPaintRoot(cwd) {
      return paintRoot.get(cwd)
    }

    /* ============================== session-switch prewarm ============================== */

    /* Everything above only fills when a PANEL MOUNTS. A session whose
       workspace the panel has never seen still paid the full cold start
       (repos discovery + summary + branches + first log page) the moment the
       user opened the Git tab from the rail or the right sidebar. The
       prewarmer closes that gap: it watches the session list — the same store
       and the same main-view criterion (retainedBy.mainView) the host itself
       uses to decide the active session — and whenever the active session's
       workspace changes, it runs exactly the READS the panel's first paint
       would run and writes them into the same cache. Opening the panel
       afterwards seeds from the warm cache and paints instantly; the mount
       refresh re-proves every field, exactly as before. Read routes only,
       always silent: any failure just means that panel opens cold, never an
       error surface. Hosts without the sessions service never arm it. */

    const PREWARM_DEBOUNCE_MS = 300
    let prewarmTimer = null
    let prewarmGeneration = 0

    /* ---- workspace repo pick core ---- */
    /* The repository the WORKSPACE belongs to, not necessarily `data.cwd`:
       when the session cwd is a subdirectory, the host reports the enclosing
       checkout as a `kind: 'workspace'` row while `isRepo` is true for any cwd
       inside it. Binding the panel to `cwd` made every path relative to the
       subdirectory, so the diff was empty (issue #30). */
    function workspaceRepoOf(data) {
      const repos = data !== null && typeof data === 'object' && Array.isArray(data.repos) ? data.repos : []
      const workspace = repos.find((row) => row !== null && typeof row === 'object' && row.kind === 'workspace' && typeof row.path === 'string' && row.path !== '')
      return workspace === undefined ? null : workspace.path
    }
    /* ---- end workspace repo pick core ---- */

    /* The panel's own repo pick order (see the repos effect in Panel): the
       session's remembered repo, the workspace's last-viewed root, the
       workspace itself when it is a repository, then the first row. Picking
       identically is what makes the warmed page THE page the panel shows. */
    function prewarmPickOf(sessionId, cwd, data) {
      const paths = data.repos.map((repo) => repo.path)
      const remembered = readRememberedRepo(sessionId)
      if (remembered !== undefined && paths.indexOf(remembered) >= 0) return remembered
      const painted = readPaintRoot(cwd)
      if (painted !== undefined && paths.indexOf(painted) >= 0) return painted
      const workspace = workspaceRepoOf(data)
      if (workspace !== null) return workspace
      if (paths.length > 0) return paths[0]
      return null
    }

    /* How many changed FILES are additions vs deletions, from the status
       letters the summary already carries (index/worktree per entry) — no
       extra git call. Untracked entries ARE additions in git's own model
       (?? = to-be-added); a rename (R/C) or a conflict counts as neither. */
    function composerFileSplitOf(summary) {
      const changes = summary !== null && summary !== undefined && summary.changes !== null && typeof summary.changes === 'object' ? summary.changes : null
      if (changes === null) return { added: 0, deleted: 0 }
      let added = 0
      let deleted = 0
      const count = (list) => {
        for (const entry of list === undefined || list === null ? [] : list) {
          if (entry.index === 'A' || entry.worktree === 'A') added += 1
          else if (entry.index === 'D' || entry.worktree === 'D') deleted += 1
        }
      }
      count(changes.staged)
      count(changes.unstaged)
      added += changes.untracked === undefined || changes.untracked === null ? 0 : changes.untracked.length
      return { added: added, deleted: deleted }
    }

    /* Total uncommitted line churn: the packed [path, additions, deletions,
       binary] rows the host's stats method returns, summed over both the
       worktree and the index passes. Untracked files have no line counts
       (git cannot diff what it does not track) — they only ever move the
       file counters above. */
    function composerStatsLinesOf(pack) {
      let additions = 0
      let deletions = 0
      if (pack !== null && pack !== undefined && typeof pack === 'object') {
        for (const row of pack.unstaged === undefined || pack.unstaged === null ? [] : pack.unstaged) { additions += row[1]; deletions += row[2] }
        for (const row of pack.staged === undefined || pack.staged === null ? [] : pack.staged) { additions += row[1]; deletions += row[2] }
      }
      return { additions: additions, deletions: deletions }
    }

    /* Whether the line counts need a refetch: any path/status move or a new
       HEAD commit/checkout invalidates them; lines rewritten inside
       already-dirty files do NOT move this — the slow COMPOSER_STATS_MS
       floor covers those. */
    function composerFingerprintOf(summary) {
      if (summary === null || summary === undefined || summary.changes === null || typeof summary.changes !== 'object') return ''
      const rows = []
      const collect = (list) => { for (const entry of list === undefined || list === null ? [] : list) rows.push(entry.path + ':' + entry.index + entry.worktree) }
      collect(summary.changes.staged)
      collect(summary.changes.unstaged)
      collect(summary.changes.untracked)
      collect(summary.changes.conflicted)
      rows.sort()
      return rows.join('|') + '#' + String(summary.head === undefined || summary.head === null ? '' : summary.head)
    }

    async function prewarmWorkspace(sessionId, cwd) {
      const generation = ++prewarmGeneration
      try {
        let data = readPaintRepos(cwd)
        if (data === undefined) {
          data = await request('repos', { cwd: cwd, extraPaths: readManualRepos(sessionId) })
          /* A newer switch arrived while this scan ran: drop the stale
             result on the floor instead of writing and fetching on. */
          if (generation !== prewarmGeneration) return
          writePaintRepos(cwd, data)
        }
        const pick = prewarmPickOf(sessionId, cwd, data)
        if (pick === null || readPaintPage(pick) !== undefined) return
        const base = { cwd: cwd, repoRoot: pick }
        const pages = await Promise.all([
          request('summary', Object.assign({}, base, { ignored: false, stats: false })),
          request('branches', base),
          request('log', Object.assign({}, base, { skip: 0, limit: 120 })),
        ])
        if (generation !== prewarmGeneration) return
        writePaintPage(pick, { summary: pages[0], branches: pages[1], commits: pages[2].commits, hasMore: pages[2].hasMore })
      } catch (error) { void error }
    }

    /* The active session, by the host's own rule: whoever the main view
       retains (retainedBy.mainView > 0). A switch can briefly retain BOTH
       sides; the freshest updatedAt wins. Null when no session is active. */
    /* The LIVE counts come from retainInfo(id).getSnapshot(), not from the
       list row: the row's retainedBy field only refreshes with the next host
       list sync, so right after a click it still names the PREVIOUS session
       (the same reason the host's own ui-session reads retainInfo in its
       publishMain). cwd and updatedAt still come from the row. */
    function activeSessionOf(ctx) {
      try {
        const sessions = ctx.get('sessions')
        const list = sessions !== undefined && sessions !== null ? sessions.list : undefined
        if (list === undefined || typeof list.getSnapshot !== 'function') return null
        if (typeof sessions.retainInfo !== 'function') return null
        const snapshot = list.getSnapshot()
        if (snapshot === null || typeof snapshot !== 'object' || snapshot.byId === undefined || snapshot.byId === null) return null
        let active = null
        for (const key of Object.keys(snapshot.byId)) {
          const entry = snapshot.byId[key]
          if (entry === null || typeof entry !== 'object') continue
          let main = 0
          try {
            const info = sessions.retainInfo(key)
            const counted = info !== undefined && info !== null && typeof info.getSnapshot === 'function' ? info.getSnapshot() : null
            const retained = counted !== null && typeof counted === 'object' ? counted.retainedBy : null
            main = retained !== undefined && retained !== null && typeof retained === 'object'
              ? (typeof retained.mainView === 'number' ? retained.mainView : 0)
              : 0
          } catch (error) { void error }
          if (main <= 0) continue
          if (active === null || entry.updatedAt > active.updatedAt) active = entry
        }
        return active
      } catch (error) { void error; return null }
    }

    function schedulePrewarm(ctx) {
      if (prewarmTimer !== null) clearTimeout(prewarmTimer)
      prewarmTimer = setTimeout(() => {
        prewarmTimer = null
        const active = activeSessionOf(ctx)
        if (active === null) return
        if (typeof active.cwd !== 'string' || active.cwd === '') return
        const sessionId = typeof active.id === 'string' ? active.id : 'default'
        /* Skip everything when BOTH cache layers already cover what the panel
           would paint: repos fresh AND the pick's page kept warm. */
        const cachedRepos = readPaintRepos(active.cwd)
        if (cachedRepos !== undefined) {
          const pick = prewarmPickOf(sessionId, active.cwd, cachedRepos)
          if (pick !== null && readPaintPage(pick) !== undefined) return
        }
        void prewarmWorkspace(sessionId, active.cwd)
      }, PREWARM_DEBOUNCE_MS)
    }

    /* ============================== storage ============================== */

    /* ---- tree UI state (v0.13.1): the session-scoped seats remount on every
       session switch, and component state died with them — branch sections
       snapped back to defaults and folders re-folded. One localStorage home,
       GLOBAL by design: which sections you keep folded is a habit, not a
       property of the repository. ---- */
    const TREE_KEY = 'dsh-git-board.tree.v1'

    function readTreeState() {
      try {
        const raw = window.localStorage.getItem(TREE_KEY)
        if (raw === null || raw === '') return null
        const parsed = JSON.parse(raw)
        return parsed !== null && typeof parsed === 'object' ? parsed : null
      } catch (error) { void error }
      return null
    }

    function writeTreeState(state) {
      try { window.localStorage.setItem(TREE_KEY, JSON.stringify(state)) } catch (error) { void error }
    }

    /* ---- cross-repo overview (issue #37): which face the panel opens in.
       GLOBAL like the tree state — a person working across repositories wants
       every panel to open the same way. Default stays the single repository. ---- */
    const VIEW_MODE_KEY = 'dsh-git-board.view.v1'

    function readViewMode() {
      try {
        const raw = window.localStorage.getItem(VIEW_MODE_KEY)
        return raw === 'all' ? 'all' : 'repo'
      } catch (error) { void error }
      return 'repo'
    }

    function writeViewMode(mode) {
      try { window.localStorage.setItem(VIEW_MODE_KEY, mode === 'all' ? 'all' : 'repo') } catch (error) { void error }
    }

    function treeSectionDefaults() {
      return { favorites: false, remote: false, tags: true }
    }

    function treeSectionsOf(stored) {
      const sections = stored !== null && typeof stored === 'object' && stored.sections !== null && typeof stored.sections === 'object'
        ? stored.sections
        : {}
      return Object.assign(treeSectionDefaults(), sections)
    }

    /* ---- ai commit pickers (issue #7): the model catalog and per-model
       reasoning efforts, served by the host's commit-models / commit-efforts
       routes. Cached for a short window so the settings card can mount twice
       without asking twice; a failed or empty lookup degrades the row to its
       plain text field (the hand-typed value keeps working: routing accepts
       unlisted ids), never to an error. ---- */
    const PICKER_TTL_MS = 30_000
    let commitCatalogCache = null
    let commitCatalogFlight = null
    const commitEffortsCache = new Map()

    function pickerProvidersOf(catalog) {
      if (catalog === null || typeof catalog !== 'object' || !Array.isArray(catalog.providers)) return null
      return catalog.providers
    }

    async function fetchCommitCatalog() {
      if (commitCatalogCache !== null && Date.now() - commitCatalogCache.at < PICKER_TTL_MS) {
        return pickerProvidersOf(commitCatalogCache.value)
      }
      if (commitCatalogFlight !== null) return commitCatalogFlight
      commitCatalogFlight = request('commit-models', {})
        .then(
          (value) => {
            commitCatalogCache = { at: Date.now(), value: value }
            return pickerProvidersOf(value)
          },
          () => null,
        )
      commitCatalogFlight.then(() => { commitCatalogFlight = null }, () => { commitCatalogFlight = null })
      return commitCatalogFlight
      return commitCatalogFlight
    }

    const MAX_PERSISTED_SESSIONS = 100
    const MAX_EFFORTS_CACHE = 64

    function pruneObjectKeys(obj, maxKeys) {
      const keys = Object.keys(obj)
      if (keys.length <= maxKeys) return obj
      for (const oldKey of keys.slice(0, keys.length - maxKeys)) delete obj[oldKey]
      return obj
    }

    async function fetchCommitEfforts(model) {
      const hit = commitEffortsCache.get(model)
      if (hit !== undefined && Date.now() - hit.at < PICKER_TTL_MS) return hit.value
      const value = await request('commit-efforts', { model: model })
      commitEffortsCache.delete(model)
      commitEffortsCache.set(model, { at: Date.now(), value: value })
      while (commitEffortsCache.size > MAX_EFFORTS_CACHE) {
        commitEffortsCache.delete(commitEffortsCache.keys().next().value)
      }
      return value
    }

    function readRememberedRepo(sessionId) {
      try {
        const raw = window.localStorage.getItem(REPO_KEY)
        if (raw === null || raw === '') return undefined
        const parsed = JSON.parse(raw)
        if (parsed === null || typeof parsed !== 'object') return undefined
        const value = parsed[sessionId]
        return typeof value === 'string' && value !== '' ? value : undefined
      } catch (error) { void error }
      return undefined
    }

    function rememberRepo(sessionId, repoPath) {
      try {
        const raw = window.localStorage.getItem(REPO_KEY)
        const parsed = raw === null || raw === '' ? {} : JSON.parse(raw)
        const next = parsed !== null && typeof parsed === 'object' ? parsed : {}
        delete next[sessionId]
        next[sessionId] = repoPath
        pruneObjectKeys(next, MAX_PERSISTED_SESSIONS)
        window.localStorage.setItem(REPO_KEY, JSON.stringify(next))
      } catch (error) { void error }
    }

    /** Paths this session opened by hand, newest first (issue #29). */
    function readManualRepos(sessionId) {
      try {
        const raw = window.localStorage.getItem(MANUAL_REPO_KEY)
        if (raw === null || raw === '') return []
        const parsed = JSON.parse(raw)
        if (parsed === null || typeof parsed !== 'object') return []
        const list = parsed[sessionId]
        if (!Array.isArray(list)) return []
        return list.filter((entry) => typeof entry === 'string' && entry !== '').slice(0, MANUAL_REPO_LIMIT)
      } catch (error) { void error }
      return []
    }

    function rememberManualRepo(sessionId, repoPath) {
      if (typeof repoPath !== 'string' || repoPath === '') return
      try {
        const raw = window.localStorage.getItem(MANUAL_REPO_KEY)
        const parsed = raw === null || raw === '' ? {} : JSON.parse(raw)
        const next = parsed !== null && typeof parsed === 'object' ? parsed : {}
        const current = Array.isArray(next[sessionId]) ? next[sessionId] : []
        delete next[sessionId]
        next[sessionId] = [repoPath].concat(current.filter((entry) => entry !== repoPath)).slice(0, MANUAL_REPO_LIMIT)
        pruneObjectKeys(next, MAX_PERSISTED_SESSIONS)
        window.localStorage.setItem(MANUAL_REPO_KEY, JSON.stringify(next))
      } catch (error) { void error }
    }

    function forgetManualRepo(sessionId, repoPath) {
      if (typeof repoPath !== 'string' || repoPath === '') return
      try {
        const raw = window.localStorage.getItem(MANUAL_REPO_KEY)
        if (raw === null || raw === '') return
        const parsed = JSON.parse(raw)
        if (parsed === null || typeof parsed !== 'object') return
        const current = Array.isArray(parsed[sessionId]) ? parsed[sessionId] : []
        const filtered = current.filter((entry) => entry !== repoPath)
        if (filtered.length === current.length) return
        parsed[sessionId] = filtered
        window.localStorage.setItem(MANUAL_REPO_KEY, JSON.stringify(parsed))
      } catch (error) { void error }
    }

    const FAV_KEY = 'dsh-git-board.favorites.v1'

    function readFavorites(repoPath) {
      try {
        const raw = window.localStorage.getItem(FAV_KEY)
        if (raw === null || raw === '') return []
        const parsed = JSON.parse(raw)
        if (parsed === null || typeof parsed !== 'object') return []
        const list = parsed[repoPath]
        return Array.isArray(list) ? list.filter((entry) => typeof entry === 'string') : []
      } catch (error) { void error }
      return []
    }

    function toggleFavorite(repoPath, branch) {
      const current = readFavorites(repoPath)
      const next = current.indexOf(branch) >= 0 ? current.filter((entry) => entry !== branch) : current.concat([branch])
      try {
        const raw = window.localStorage.getItem(FAV_KEY)
        const parsed = raw === null || raw === '' ? {} : JSON.parse(raw)
        const all = parsed !== null && typeof parsed === 'object' ? parsed : {}
        all[repoPath] = next
        window.localStorage.setItem(FAV_KEY, JSON.stringify(all))
      } catch (error) { void error }
      return next
    }

    const RAIL_KEY = 'dsh-git-board.rail.v1'

    /* The action rail is user-composed. RAIL_SPECS is the canonical set AND the
       default order; a stored config only holds a permutation plus the ids the
       user hid, and normalizeRail() drops unknown ids and appends missing ones —
       so a version that adds an action never breaks a stored config. */
    const RAIL_SPECS = [
      { id: 'refresh', icon: 'refresh', key: 'toolbar.refresh', tone: 'accent' },
      /* View actions. The tree toggle lives here as well as in the compact header
         because a persisted treeOpen=false would otherwise have no way back:
         compact is the only chrome with a header button, and it used to render
         that button only while the tree was OPEN. */
      { id: 'changes', icon: 'workbench', key: 'toolbar.workbench', tone: 'secondary' },
      { id: 'tree', icon: 'branch', key: 'toolbar.tree', tone: 'secondary' },
      { id: 'worktrees', icon: 'folder', key: 'worktrees.title', tone: 'secondary' },
      /* The official right-sidebar dock (float / re-dock / split / full screen).
         They only render where that service exists — see dockFaceOf(). */
      { id: 'float', icon: 'float', key: 'action.float', tone: 'accent' },
      { id: 'split', icon: 'split', key: 'action.split', tone: 'secondary' },
      { id: 'fullscreen', icon: 'fullscreen', key: 'action.fullscreen', tone: 'secondary' },
      { id: 'newBranch', icon: 'branchCreate', key: 'toolbar.newBranch', tone: 'success' },
      { id: 'checkout', icon: 'checkout', key: 'action.checkout', tone: 'accent' },
      { id: 'delete', icon: 'trash', key: 'action.delete', tone: 'danger' },
      { id: 'compare', icon: 'compare', key: 'action.compare', tone: 'violet' },
      { id: 'diff', icon: 'diff', key: 'action.showDiff', tone: 'secondary' },
      { id: 'stash', icon: 'stash', key: 'action.stash', tone: 'cyan' },
      { id: 'tag', icon: 'tag', key: 'action.newTagHere', tone: 'warn' },
      { id: 'favorite', icon: 'star', key: 'action.favorite', tone: 'warn' },
      /* fetch keeps its own button (user walked back the removal, 2026-10-10);
         the refresh button ALSO fetches when clicked manually — refresh means
         "see whether the remote has anything new", and the dedicated fetch is
         still there for the explicit gesture. */
      { id: 'fetch', icon: 'fetch', key: 'toolbar.fetch', tone: 'cyan' },
      { id: 'pull', icon: 'pull', key: 'toolbar.pull', tone: 'accent' },
      { id: 'push', icon: 'push', key: 'toolbar.push', tone: 'success' },
      /* The ⋯ menu moved to the changes-section header (user correction,
         2026-10-10: the SCM ▸ menu lives where the changes live, not on the
         rail). Nothing else about the menu changed. */
    ]
    const RAIL_IDS = RAIL_SPECS.map((spec) => spec.id)
    /* Actions that arrange the view rather than touch the repository, so a running
       git command never greys them out. */
    const RAIL_VIEW_IDS = ['changes', 'tree', 'worktrees', 'float', 'split', 'fullscreen']
    const RAIL_DOCK_IDS = ['float', 'split', 'fullscreen']

    function normalizeRail(raw) {
      const source = raw !== null && typeof raw === 'object' ? raw : {}
      const order = []
      const storedOrder = Array.isArray(source.order) ? source.order : []
      for (const id of storedOrder) {
        if (typeof id === 'string' && RAIL_IDS.indexOf(id) >= 0 && order.indexOf(id) < 0) order.push(id)
      }
      for (const id of RAIL_IDS) { if (order.indexOf(id) < 0) order.push(id) }
      const hidden = []
      const storedHidden = Array.isArray(source.hidden) ? source.hidden : []
      for (const id of storedHidden) {
        if (typeof id === 'string' && RAIL_IDS.indexOf(id) >= 0 && hidden.indexOf(id) < 0) hidden.push(id)
      }
      return { order, hidden }
    }

    /* ---------------------------------------------------------------------
       Where the rail config LIVES. dsh >= 0.2.2-rc.1 serves a plugin's row
       Config to the browser through ctx.configForms, so the settings card, the
       action rail and the in-panel order editor read ONE document. The legacy
       localStorage home is only read once by migrateRailConfig() below; nothing
       writes it any more.
       --------------------------------------------------------------------- */
    const RAIL_NS = 'git-board'
    /* One write window for the settings card: a burst of switches becomes one
       atomic mutation instead of a stream the Host can lose. */
    const FLUSH_MS = 250
    const RAIL_MIGRATED_KEY = 'dsh-git-board.rail.v1.migrated'
    let railForm = null
    let railMigrating = false
    const railWatchers = new Set()

    /* ---- rail config core (pure: tests/smoke.mjs slices this block) ---- */
    function railFieldOf(id) {
      return 'rail' + id.charAt(0).toUpperCase() + id.slice(1)
    }

    /* Stored row Config -> the { order, hidden } shape the rail uses. `railOrder`
       is a comma-separated permutation; unknown or duplicate ids are dropped and
       every action missing from it is appended in code order, so a document
       written by an older version never hides an action added later. */
    function railOrderOf(source) {
      const order = []
      const stored = typeof source.railOrder === 'string' ? source.railOrder.split(',') : []
      for (const id of stored) {
        if (RAIL_IDS.indexOf(id) < 0 || order.indexOf(id) >= 0) continue
        order.push(id)
      }
      for (const id of RAIL_IDS) if (order.indexOf(id) < 0) order.push(id)
      return order
    }

    function railOrderText(order) {
      const input = Array.isArray(order) ? order : []
      const normalized = input.filter((id, index) => RAIL_IDS.indexOf(id) >= 0 && input.indexOf(id) === index)
      for (const id of RAIL_IDS) if (normalized.indexOf(id) < 0) normalized.push(id)
      // The code order is the schema default; storing it as '' keeps a reset
      // from writing a redundant 200-byte string.
      return normalized.join(',') === RAIL_IDS.join(',') ? '' : normalized.join(',')
    }

    function railConfigOfValues(values) {
      const source = values !== null && typeof values === 'object' ? values : {}
      const hidden = RAIL_IDS.filter((id) => source[railFieldOf(id)] === false)
      return { order: railOrderOf(source), hidden: hidden }
    }

    function railValuesOfConfig(config) {
      const values = {}
      for (const id of RAIL_IDS) values[railFieldOf(id)] = config.hidden.indexOf(id) < 0
      values.railOrder = railOrderText(config.order)
      return values
    }

    /* ---- end rail config core ---- */

    /* The three AI-commit settings live in the same row Config document the
       settings card writes; the panel reads them per render, so a change in the
       card applies to the next click without a reload. */
    function readCommitSettings() {
      let values = {}
      const ready = railFormReady()
      if (ready !== null && ready.value !== null && typeof ready.value === 'object') values = ready.value
      const text = (field, max) => (typeof values[field] === 'string' ? values[field].trim().slice(0, max) : '')
      return { model: text('commitModel', 120), reasoning: text('commitReasoning', 60), prompt: text('commitPrompt', 2000) }
    }

    /* The history list's date column format (issue #26), read from the same row
       Config document as the AI-commit settings. An absent or unknown value is
       the shipped default, so a document written by an older version keeps
       rendering relative labels. */
    function readDateFormat() {
      const ready = railFormReady()
      if (ready === null) return 'relative'
      const value = ready.value !== null && typeof ready.value === 'object' ? ready.value.dateFormat : undefined
      return value === 'absolute' ? 'absolute' : 'relative'
    }

    function railFormReady() {
      if (railForm === null) return null
      const snapshot = railForm.getSnapshot()
      if (snapshot === null || snapshot === undefined || snapshot.status !== 'ready' || snapshot.value === undefined) return null
      return snapshot
    }

    /* The conversation seat's immersive mode (issue #8 round 3, placement
       group): the view rides the host's composer-overlay contract so it fills
       the WHOLE conversation height, and the composer seat hides while the Git
       view owns the ring. Default ON — that full-height space is why the tab
       placement exists at all; the settings card flips it live. A host without
       the row Config keeps the immersive seat (same policy as the tab switch). */
    function conversationImmersiveEnabled() {
      const ready = railFormReady()
      if (ready === null) return true
      const value = ready.value !== null && typeof ready.value === 'object' ? ready.value.immersive : undefined
      return value !== false
    }

    function readRailConfig() {
      const ready = railFormReady()
      if (ready !== null) return railConfigOfValues(ready.value)
      // Before the host answers there is no document to show; the code order is
      // the honest placeholder (the real values arrive through the subscription).
      return normalizeRail(null)
    }

    /* `form` lets a caller write through the exact handle it read from; without
       it the module handle is used. The row Config is the only home: when it is
       not ready (or read-only) the write is refused rather than landing in the
       retired localStorage key. */
    function writeRailConfig(config, form) {
      const active = form !== undefined && form !== null && typeof form.getSnapshot === 'function' ? form : railForm
      let ready = null
      try {
        const snapshot = active === null || active === undefined ? null : active.getSnapshot()
        if (snapshot !== null && snapshot !== undefined && snapshot.status === 'ready' && snapshot.value !== undefined) ready = snapshot
      } catch (error) { void error }
      if (ready === null || ready.writable !== true || typeof active.set !== 'function') return
      railForm = active
      const current = ready.value !== null && typeof ready.value === 'object' ? ready.value : {}
      const write = (field, value) => {
        const written = active.set(field, value)
        if (written !== undefined && written !== null && typeof written.then === 'function') {
          void written.then((accepted) => {
            if (accepted === false) console.warn('[dsh-git-board] rail setting "' + field + '" was refused by the host')
          }, (error) => { console.warn('[dsh-git-board] rail setting write failed: ' + String(error && error.message ? error.message : error)) })
        }
      }
      // Only the fields that actually changed: one write, not sixteen.
      for (const id of RAIL_IDS) {
        const field = railFieldOf(id)
        const visible = config.hidden.indexOf(id) < 0
        // Every rail switch defaults to true in the schema; an absent field means
        // "shown", so only a real change needs a write.
        const accepted = current[field] === undefined ? true : current[field]
        if (accepted !== visible) write(field, visible)
      }
      /* The order is one compact string; '' is the code order (the schema
         default), so a reset does not write a redundant permutation. */
      const order = railOrderText(config.order)
      const stored = typeof current.railOrder === 'string' ? current.railOrder : ''
      if (stored !== order) write('railOrder', order)
    }

    /* One switch, one field, one write — computed from the value the user just
       chose rather than from a whole-config snapshot that may predate the click.
       The card edits one field at a time, and a full-config write derived from a
       stale render clobbers whichever sibling was toggled a moment earlier
       (measured on 16 rapid toggles: 4 fields never reached the row Config and
       reverted on reload).
       Returns the write's disposition so the caller can roll its optimistic value
       back and say so instead of leaving a switch that lies:
         sent:true            + settled:Promise<boolean> when the Host answers
         sent:false, reason   'read-only' | 'not-ready' | 'unknown'. */
    function writeRailFields(ops, form) {
      const active = form !== undefined && form !== null && typeof form.getSnapshot === 'function' ? form : railForm
      let ready = null
      try {
        const snapshot = active === null || active === undefined ? null : active.getSnapshot()
        if (snapshot !== null && snapshot !== undefined && snapshot.status === 'ready' && snapshot.value !== undefined) ready = snapshot
      } catch (error) { void error }
      if (ready !== null) {
        if (ready.writable !== true || typeof active.mutate !== 'function') return { sent: false, reason: 'read-only' }
        railForm = active
        const settled = Promise.resolve(active.mutate(ops)).then(
          (accepted) => accepted !== false,
          (error) => {
            console.warn('[dsh-git-board] rail setting write failed: ' + String(error && error.message ? error.message : error))
            return false
          },
        )
        return { sent: true, settled: settled }
      }
      /* No row Config (or it has not answered yet): never fall back to the
         retired localStorage key. */
      return { sent: false, reason: 'not-ready' }
    }

    /* One switch's write. The card batches a burst through writeRailFields so the
       Host sees one atomic mutation instead of a stream of overlapping ones. */
    function writeRailField(field, value, form) {
      return writeRailFields([{ op: 'set', path: [field], value: value }], form)
    }

    /* One-shot move of the pre-settings rail config into the row Config: read the
       legacy value ONCE, write it through, mark it done. After this the row Config
       is the only source (the legacy key is left untouched as a paper trail, but
       nothing writes it any more on this host). */
    function migrateRailConfig(form) {
      try {
        if (window.localStorage.getItem(RAIL_MIGRATED_KEY) !== null) return
        if (railMigrating === true) return
        const done = () => {
          railMigrating = false
          try { window.localStorage.setItem(RAIL_MIGRATED_KEY, '1') } catch (error) { void error }
        }
        const raw = window.localStorage.getItem(RAIL_KEY)
        if (raw === null || raw === '') { done(); return }
        const values = railValuesOfConfig(normalizeRail(JSON.parse(raw)))
        const ready = railFormReady()
        const accepted = ready !== null && ready.value !== null && typeof ready.value === 'object' ? ready.value : {}
        const ops = []
        for (const id of RAIL_IDS) {
          const field = railFieldOf(id)
          if (accepted[field] === values[field]) continue
          ops.push({ op: 'set', path: [field], value: values[field] === true })
        }
        if (accepted.railOrder !== values.railOrder) ops.push({ op: 'set', path: ['railOrder'], value: values.railOrder })
        if (ops.length === 0) { done(); return }
        /* ONE atomic mutation, and the marker ONLY once the Host accepted it.
           The per-field set() loop this replaces fired sixteen unawaited writes
           and stamped the marker right away, so on a real profile fifteen of the
           sixteen fields (and in one case all of them) never reached the row
           Config and were never retried — an upgrade silently lost the user's
           rail settings while the marker claimed success. A refusal, a failed
           write or a superseded one now leaves the marker unwritten so the next
           load migrates again. */
        railMigrating = true
        const outcome = writeRailFields(ops, form)
        if (outcome.sent !== true) {
          railMigrating = false
          console.warn('[dsh-git-board] legacy rail migration was refused (' + String(outcome.reason) + '); it stays unmarked and is retried')
          return
        }
        if (outcome.settled === undefined) { done(); return }
        void outcome.settled.then((acceptedWrite) => {
          if (acceptedWrite === true) { done(); return }
          railMigrating = false
          console.warn('[dsh-git-board] legacy rail migration was not accepted; it stays unmarked and is retried')
        })
      } catch (error) { void error }
    }

    function subscribeRailConfig(listener) {
      railWatchers.add(listener)
      return () => { railWatchers.delete(listener) }
    }

    function notifyRailConfig() {
      for (const listener of Array.from(railWatchers)) {
        try { listener() } catch (error) { void error }
      }
    }

    /* ============================== pane sizes ============================== */

    /* ---- pane sizing core (pure: tests/smoke.mjs slices this block and drives
       it through new Function, so it must stay free of window/DOM/React) ---- */

    /* Every fixed pane size in the layout became draggable (issue #5), and the
       result is remembered PER SURFACE. The same registration renders in the
       bottom workbench (wide and flat) and in the native right sidebar (narrow
       and tall), and a 290px changes column that is right in one is half the
       panel in the other. The bucket is therefore `chrome:wide|tall`, and what
       is stored is a RATIO of the measured container: resizing the dock or the
       window rescales the panes instead of breaking the layout. */
    const PANES_KEY = 'dsh-git-board.panes.v1'
    /* Layout revision for the stacked (narrow/tall) panes only. The default
       tree/changes split there became lighter in the desktop-client-inspired
       refresh; existing installations receive that split once while their
       custom column widths and tree-fold choice stay untouched. */
    const PANES_LAYOUT_KEY = 'dsh-git-board.panes.layout'
    const PANES_LAYOUT_REV = '2026-12-stacked'
    /* Every chrome can now move all three panes (the detail diff window used to
       be a fixed max-height:55% in the columns chrome — user report: it could
       not be resized). The DIFF pane is special: it is carved out of the middle
       pane, so it is sized by HEIGHT in every chrome, even where the other
       panes measure width (columns). */
    const PANE_CHROME_KEYS = {
      columns: ['tree', 'changes', 'diff'],
      /* v0.26.1: BOTH stacked chromes put the history list and the diff in one
         TABBED window (history | diff) under the changes list, so the diff is
         no longer a pane of its own here — it fills the tab body. Only the
         three-column chrome still splits the diff out of the middle column. */
      stack: ['tree', 'changes'],
      compact: ['tree', 'changes'],
    }
    /* Whether a key measures a height (stacked chromes) or a width (columns).
       This is the chrome's DEFAULT for the tree/changes panes; the diff pane
       overrides it to height unconditionally (see paneGeometry). */
    const PANE_HEIGHT_CHROME = { columns: false, stack: true, compact: true }
    /* The pane a separator resizes, and the key its label is translated from. */
    const PANE_NAME_KEYS = { tree: 'toolbar.tree', changes: 'changes.title', diff: 'pane.diff' }
    /* Hard limits in px: a gutter moves a pane between these and nothing else,
       so no pane can ever be dragged down to zero. */
    const PANE_LIMITS = {
      'columns:tree': { min: 140, max: 560 },
      'columns:changes': { min: 200, max: 640 },
      'columns:diff': { min: 120, max: 900 },
      'stack:tree': { min: 100, max: 420 },
      'stack:changes': { min: 120, max: 720 },
      'compact:tree': { min: 100, max: 420 },
      'compact:changes': { min: 120, max: 720 },
    }
    /* Defaults are mirrored in the stylesheet so an undragged pane needs no
       inline override: the column sizes are unchanged, the diff's 0.55 IS the
       stylesheet's max-height:55%, and the stacked chromes below match their
       tree/changes max-height pins. A dragged pane is stored as a ratio. */
    const PANE_DEFAULTS = {
      'columns:tree': { px: 200 },
      'columns:changes': { px: 290 },
      'columns:diff': { ratio: 0.55 },
      /* Narrow/tall seats read changes and history first, like GitHub
         Desktop and VS Code: the branch tree is a secondary navigator, so
         its fresh default stays compact instead of pushing history below
         the fold. Dragged sizes remain stored per bucket as before. */
      'stack:tree': { ratio: 0.20 },
      'stack:changes': { ratio: 0.70 },
      'compact:tree': { ratio: 0.22 },
      'compact:changes': { ratio: 0.70 },
    }
    const PANE_MAIN_MIN_W = 360
    const PANE_MAIN_MIN_H = 150
    /* The reserve above is the IDEAL the clamp aims for. When the panel is simply
       too small for every default at once, aiming for it would put a pane's
       ceiling BELOW the box that pane already occupies — and the first drag would
       then shrink it instead of growing it. Below that point the middle pane
       keeps this hard floor instead, and the pane's own current size always wins
       (see paneGeometry). */
    const PANE_MAIN_FLOOR_PX = 120
    const PANE_HISTORY_MIN_H = 120
    /* Hit area of one gutter, and how many of them sit in the body. The
       history↔diff separator lives inside the middle pane, so it is not counted
       against the body's own budget. */
    const PANE_GUTTER_PX = 8
    const PANE_BODY_GUTTERS = { columns: 2, stack: 2, compact: 2 }
    const PANE_BUCKETS = Object.keys(PANE_CHROME_KEYS).reduce(
      (all, chrome) => all.concat([chrome + ':wide', chrome + ':tall']), [])

    /* Two measurements are the same when every pane they know about is. */
    function samePaneSizes(current, next) {
      const keys = Object.keys(current)
      if (keys.length !== Object.keys(next).length) return false
      for (const key of keys) { if (current[key] !== next[key]) return false }
      return true
    }

    function panBucket(chrome, box) {
      return chrome + (box.height > box.width ? ':tall' : ':wide')
    }

    /* Storage is untrusted, so this keeps normalizeRail()'s discipline: unknown
       buckets, unknown keys, non-finite numbers and out-of-range ratios are all
       dropped. A ratio is a fraction of the container, so it lives in (0, 1]. */
    function normalizePanes(raw) {
      const source = raw !== null && typeof raw === 'object' ? raw : {}
      const stored = source.panes !== null && typeof source.panes === 'object' ? source.panes : {}
      const panes = {}
      for (const bucket of PANE_BUCKETS) {
        const entry = stored[bucket]
        if (entry === null || typeof entry !== 'object') continue
        const keys = PANE_CHROME_KEYS[bucket.slice(0, bucket.indexOf(':'))]
        const clean = {}
        for (const key of keys) {
          const value = entry[key]
          if (typeof value !== 'number' || Number.isFinite(value) === false) continue
          if (value <= 0 || value > 1) continue
          clean[key] = value
        }
        if (Object.keys(clean).length > 0) panes[bucket] = clean
      }
      return { treeOpen: source.treeOpen !== false, panes: panes }
    }

    /* Immutable single-key update. ratio === null removes the override, which is
       exactly what the double-click reset does. */
    function withPaneRatio(config, bucket, key, ratio) {
      const panes = {}
      for (const name of PANE_BUCKETS) {
        if (config.panes[name] !== undefined) panes[name] = config.panes[name]
      }
      const entry = {}
      const current = panes[bucket] === undefined ? {} : panes[bucket]
      for (const name of PANE_CHROME_KEYS[bucket.slice(0, bucket.indexOf(':'))]) {
        if (current[name] !== undefined) entry[name] = current[name]
      }
      if (ratio === null) delete entry[key]
      else entry[key] = ratio
      if (Object.keys(entry).length === 0) delete panes[bucket]
      else panes[bucket] = entry
      return { treeOpen: config.treeOpen, panes: panes }
    }

    /* Stored ratios (or today's defaults) → concrete px for the current chrome,
       clamped against the measured container. `overrides` holds only the panes
       the user actually dragged (absent = leave the stylesheet default alone);
       `effective` is what the clamp math used; `limits` is the range each gutter
       is allowed to hand back. `laidOut` is what the panes actually measure right
       now, which beats the stylesheet default when a pane is content-sized: the
       stacked chrome caps the changes pane at 46%, but a three-file summary only
       takes 30%, and reserving the cap would freeze the tree above it. */
    function paneGeometry(chrome, box, config, laidOut) {
      const height = PANE_HEIGHT_CHROME[chrome] === true
      const reference = height ? box.height : box.width
      const bucket = panBucket(chrome, box)
      const ready = config !== null && typeof config === 'object'
      const source = ready && config.panes !== null && typeof config.panes === 'object' ? config.panes : {}
      const ratios = source[bucket] !== null && typeof source[bucket] === 'object' ? source[bucket] : {}
      const measured = laidOut !== null && typeof laidOut === 'object' ? laidOut : {}
      const keys = PANE_CHROME_KEYS[chrome].slice()
      /* A folded tree has no pane and no gutter, so it must not reserve room. */
      if (ready && config.treeOpen === false) {
        const at = keys.indexOf('tree')
        if (at >= 0) keys.splice(at, 1)
      }
      const overrides = {}
      const effective = {}
      const limits = {}
      const sizeOf = (key) => (effective[key] === undefined ? 0 : effective[key])
      /* The diff is carved out of the middle pane, so it measures HEIGHT in
         every chrome — even in columns, where tree/changes run sideways and
         the chrome's own dimension is width. Its ratios therefore divide the
         body HEIGHT, whatever `reference` says. */
      const referenceOf = (key) => (key === 'diff' ? box.height : reference)
      for (const key of keys) {
        const spec = PANE_DEFAULTS[chrome + ':' + key]
        const fallback = spec === undefined ? 0 : (spec.px === undefined ? spec.ratio * referenceOf(key) : spec.px)
        const live = measured[key]
        effective[key] = typeof live === 'number' && Number.isFinite(live) && live > 0 ? live : fallback
      }
      const space = Math.max(0, reference - PANE_BODY_GUTTERS[chrome] * PANE_GUTTER_PX)
      const reserve = height ? PANE_MAIN_MIN_H : PANE_MAIN_MIN_W
      /* Deterministic order: changes, then tree, then diff. The diff is carved
         out of the middle pane, so it is clamped last — against whatever the
         first two left behind, minus the history list's own minimum. */
      for (const key of ['changes', 'tree', 'diff']) {
        if (keys.indexOf(key) < 0) continue
        const spec = PANE_LIMITS[chrome + ':' + key]
        const current = sizeOf(key)
        let ceiling = spec.max
        if (key === 'diff') {
          /* The diff lives INSIDE the main pane, so its height budget is the
             main pane's height: the full body height in the columns chrome
             (the other panes run sideways there and share none of it), the
             body height minus the stacked siblings otherwise. Either way the
             history list keeps its own minimum. */
          const main = height
            ? space - sizeOf('changes') - sizeOf('tree') - PANE_GUTTER_PX
            : box.height
          ceiling = Math.min(ceiling, main - PANE_HISTORY_MIN_H)
        } else {
          let taken = 0
          for (const other of keys) { if (other !== key && other !== 'diff') taken += sizeOf(other) }
          /* Two tiers, because one number cannot serve both jobs. The IDEAL keeps
             the middle pane at its reserve — that is what a roomy panel gets. The
             relaxed tier only kicks in when the ideal would land BELOW the box
             this pane already occupies (a 674px column cannot hold 200 + 290 + 240
             at once), and it exists so the clamp degrades to "you may not grow
             much" instead of "the first drag to the right shrinks you". */
          const ideal = space - reserve - taken
          ceiling = Math.min(ceiling, current > ideal ? space - PANE_MAIN_FLOOR_PX - taken : ideal)
        }
        /* The clamp may refuse to GROW a pane; it may never shrink one the user
           did not touch — so the ceiling is never below the pane's current box,
           and the aria window says exactly that. */
        const cap = Math.max(spec.max, Math.round(current))
        const high = Math.min(cap, Math.max(spec.min, Math.round(ceiling), Math.round(current)))
        limits[key] = { min: spec.min, max: high }
        const ratio = ratios[key]
        if (typeof ratio === 'number' && Number.isFinite(ratio)) {
          const px = Math.round(Math.min(Math.max(ratio * referenceOf(key), spec.min), high))
          overrides[key] = px
          effective[key] = px
        }
      }
      return { bucket: bucket, overrides: overrides, effective: effective, limits: limits }
    }
    /* ---- end pane sizing core ---- */

    function readPanes() {
      try {
        const raw = window.localStorage.getItem(PANES_KEY)
        if (raw === null || raw === '') return normalizePanes(null)
        const config = normalizePanes(JSON.parse(raw))
        if (window.localStorage.getItem(PANES_LAYOUT_KEY) !== PANES_LAYOUT_REV) {
          const panes = {}
          for (const bucket of Object.keys(config.panes)) {
            if (bucket.indexOf('stack:') !== 0 && bucket.indexOf('compact:') !== 0) panes[bucket] = config.panes[bucket]
          }
          const next = normalizePanes({ treeOpen: config.treeOpen, panes: panes })
          writePanes(next)
          window.localStorage.setItem(PANES_LAYOUT_KEY, PANES_LAYOUT_REV)
          return next
        }
        return config
      } catch (error) { void error }
      return normalizePanes(null)
    }

    function writePanes(config) {
      try { window.localStorage.setItem(PANES_KEY, JSON.stringify(normalizePanes(config))) } catch (error) { void error }
    }

    /* ============================== dock actions ============================== */

    /* ---- dock action core (pure: tests/smoke.mjs slices this block) ---- */

    /* The official right sidebar (ui-sidebar-right) is the only surface that can
       float a tab out, dock it back, split its pane or take it full screen, and it
       is NOT there on every host: with dsh-better-sidebar loaded this panel lives
       in THAT dock, an old host has no sidebarRight at all, and even on a host that
       ships it the service is only provided once ui-sidebar-right has mounted —
       reading it during apply() returns undefined (measured on 0.1.7-rc.2). So the
       service is read at render time, and a missing one means these actions do not
       exist for this mount: no button, no error, no console noise. */
    function dockFaceOf(ctx) {
      if (ctx === null || ctx === undefined || typeof ctx.get !== 'function') return null
      let service
      try { service = ctx.get('sidebarRight') } catch (error) { return null }
      if (service === null || service === undefined || typeof service !== 'object') return null
      if (typeof service.float !== 'function' || typeof service.dock !== 'function') return null
      return service
    }

    /* What this mount can offer. `dock` is the wiring handed down to the panel
       (null when nothing is wired, e.g. the better-sidebar door), `floatPaneId` is
       the floating pane the panel is currently drawn in, read from the float
       layer's own marker. The face publishes operations only — no layout snapshot —
       so the float state has to come from there. */
    function dockActionState(dock, floatPaneId) {
      const wired = dock !== null && typeof dock === 'object' && typeof dock.tabId === 'string'
        && dock.tabId !== '' && dock.service !== null && typeof dock.service === 'object'
      const floating = typeof floatPaneId === 'string' && floatPaneId !== ''
      return {
        wired: wired,
        floating: floating,
        float: wired,
        /* A float panel hosts exactly one tab: splitting it is not a thing. */
        split: wired && floating === false,
        fullscreen: wired && typeof dock.service.toggleFullscreen === 'function',
      }
    }
    /* ---- end dock action core ---- */

    /* The slot hands every tab body its own reader; it THROWS while the tab is not
       committed in the session, so an unreadable tab means no dock actions rather
       than a broken panel. Called from the component that owns the hook. */
    function readDockInfo(useTabInfo, ctx) {
      if (typeof useTabInfo !== 'function') return null
      const service = dockFaceOf(ctx)
      if (service === null) return null
      let info = null
      try { info = useTabInfo() } catch (error) { void error }
      if (info === null || typeof info !== 'object' || info.tab === undefined || info.panel === undefined) return null
      if (typeof info.tab.id !== 'string') return null
      return {
        service: service,
        tabId: info.tab.id,
        paneId: typeof info.panel.id === 'string' ? info.panel.id : '',
        fullscreen: info.sidebar !== undefined && info.sidebar !== null && info.sidebar.fullscreen === true,
      }
    }

    /* ============================== formatting ============================== */

    function relativeTime(iso) {
      if (typeof iso !== 'string' || iso === '') return ''
      const then = Date.parse(iso)
      if (!Number.isFinite(then)) return ''
      const seconds = Math.max(0, Math.round((Date.now() - then) / 1000))
      if (seconds < 60) return seconds + 's'
      const minutes = Math.round(seconds / 60)
      if (minutes < 60) return minutes + 'm'
      const hours = Math.round(minutes / 60)
      if (hours < 24) return hours + 'h'
      const days = Math.round(hours / 24)
      if (days < 30) return days + 'd'
      const months = Math.round(days / 30)
      if (months < 12) return months + 'mo'
      return Math.round(months / 12) + 'y'
    }

    /* Absolute date for the history list's date column (issue #26). `MM-DD HH:mm`
       inside the current year, `YYYY/MM/DD HH:mm` outside it: the year only where
       it disambiguates, and one fixed shape per row keeps the tabular column
       aligned. `now` is a parameter so the pure-function test does not depend on
       the wall clock; every caller omits it. */
    function commitDateText(iso, mode, now) {
      if (mode !== 'absolute') return relativeTime(iso)
      if (typeof iso !== 'string' || iso === '') return ''
      const at = new Date(iso)
      if (Number.isNaN(at.getTime())) return ''
      const pad = (value) => (value < 10 ? '0' + value : String(value))
      const clock = pad(at.getHours()) + ':' + pad(at.getMinutes())
      const current = now === undefined ? new Date() : new Date(now)
      if (at.getFullYear() !== current.getFullYear()) {
        return at.getFullYear() + '/' + pad(at.getMonth() + 1) + '/' + pad(at.getDate()) + ' ' + clock
      }
      return pad(at.getMonth() + 1) + '-' + pad(at.getDate()) + ' ' + clock
    }

    function shortDate(iso) {
      if (typeof iso !== 'string' || iso === '') return ''
      const at = new Date(iso)
      if (Number.isNaN(at.getTime())) return ''
      const pad = (value) => (value < 10 ? '0' + value : String(value))
      return at.getFullYear() + '/' + pad(at.getMonth() + 1) + '/' + pad(at.getDate()) + ' ' + pad(at.getHours()) + ':' + pad(at.getMinutes())
    }

    function baseName(filePath) {
      if (typeof filePath !== 'string') return ''
      const parts = filePath.split('/')
      return parts[parts.length - 1]
    }

    function dirName(filePath) {
      if (typeof filePath !== 'string') return ''
      const index = filePath.lastIndexOf('/')
      return index < 0 ? '' : filePath.slice(0, index)
    }

    /* A REAL directory tree for the "by directory" grouping (v0.18.6): files
       are inserted by path segments, then a folder that has no direct files
       and exactly one child is COMPRESSED into that child ("a/b/c" as one
       node, VS Code source-control style) — the flat per-directory heads the
       user rejected rendered every folder of a chain side by side, so
       `pkg/service` and `pkg/service/impl` looked like unrelated siblings.
       Returns the compressed roots (sorted), every foldable node id (for
       fold-all), the files sitting at the group root, and the two recursive
       helpers the renderer needs. */
    function buildDirForest(items, groupKey) {
      const root = { dirs: new Map(), files: [], path: [] }
      for (const item of items) {
        const dir = dirName(item.path)
        const parts = dir === '' ? [] : dir.split('/')
        let node = root
        for (const part of parts) {
          let child = node.dirs.get(part)
          if (child === undefined) {
            child = { dirs: new Map(), files: [], path: node.path.concat([part]) }
            node.dirs.set(part, child)
          }
          node = child
        }
        node.files.push(item)
      }
      const compress = (node) => {
        let merged = node
        while (merged.files.length === 0 && merged.dirs.size === 1) {
          const only = merged.dirs.values().next().value
          merged = { dirs: only.dirs, files: only.files, path: only.path }
        }
        return merged
      }
      const countOf = (node) => {
        let total = node.files.length
        for (const child of node.dirs.values()) total += countOf(child)
        return total
      }
      /* Compress at EVERY level, not just the roots (issue #18): the roots
         were condensed into "a/b/c" chains, but renderFolder's recursion and
         the fold-all id walk both read this function — which used to hand
         back the raw single-child chains below the first level, so a deep
         package path repeated its full prefix on every row. Each returned
         child is the deepest node of its single-child, file-less chain. */
      const sortedChildren = (node) => Array.from(node.dirs.values()).map(compress).sort((a, b) => a.path[a.path.length - 1].localeCompare(b.path[b.path.length - 1]))
      const ids = []
      const collect = (node) => {
        ids.push(groupKey + '|' + node.path.join('/'))
        for (const child of sortedChildren(node)) collect(child)
      }
      const roots = sortedChildren(root)
      for (const node of roots) collect(node)
      return { roots: roots, rootFiles: root.files, ids: ids, countOf: countOf, sortedChildren: sortedChildren }
    }

    /* ============================== commit graph ============================== */

    function buildRows(commits) {
      /* The log is a WINDOW: the oldest visible commits usually have parents
         that were never loaded. A parent outside the window must not park its
         hash on a lane — the lane would stay occupied for the rest of the
         page (the hash can never be consumed), every later branch tip would
         claim yet another fresh lane, and the drawing degenerated into a
         bundle of independent parallel lines that pushed the subjects out of
         the panel. So the pass first learns which hashes are actually on the
         board, and an edge to anything else simply ends at its commit. */
      const present = new Set()
      for (const commit of commits) present.add(commit.hash)
      const lanes = []
      /* The current branch keeps the LEFTMOST column whenever it is on the
         board: pre-seeding its hash makes that commit claim lane 0 when its
         row arrives, so HEAD's line never drifts to the right of a side
         branch (the rest of the lanes fill newest-first, see below). */
      const headCommit = commits.find((commit) => Array.isArray(commit.refs) && commit.refs.some((ref) => String(ref).indexOf('HEAD') >= 0))
      if (headCommit !== undefined) lanes.push(headCommit.hash)
      const rows = []
      for (const commit of commits) {
        const before = lanes.slice()
        let lane = lanes.indexOf(commit.hash)
        if (lane === -1) {
          lane = lanes.indexOf(null)
          if (lane === -1) { lanes.push(null); lane = lanes.length - 1 }
        }
        const parents = Array.isArray(commit.parents) ? commit.parents : []
        const parentLanes = []
        /* A commit whose parent already sits on ANOTHER lane merges into it:
           its own lane ends here and the edge is drawn across. Until v0.4.1 the
           first parent was parked on the commit's own lane unconditionally, so
           a branch that merged back into a lane to its left kept a stub of its
           own colour running on above the junction — a fork that never
           happened. Only a parent that is not on the board yet inherits the
           lane, and (v0.5.4) only a parent that is on the board at all: a
           parent past the loaded window ends the lane at this row instead of
           holding it for a commit that will never arrive. */
        if (parents.length > 0) {
          const first = lanes.indexOf(parents[0])
          if (first !== -1 && first !== lane) {
            lanes[lane] = null
            parentLanes.push(first)
          } else if (present.has(parents[0])) {
            lanes[lane] = parents[0]
          } else {
            lanes[lane] = null
          }
        } else {
          lanes[lane] = null
        }
        for (let index = 1; index < parents.length; index += 1) {
          const parent = parents[index]
          if (!present.has(parent)) continue
          let slot = lanes.indexOf(parent)
          if (slot === -1) {
            slot = lanes.indexOf(null)
            if (slot === -1) { lanes.push(parent); slot = lanes.length - 1 }
            else lanes[slot] = parent
          }
          parentLanes.push(slot)
        }
        rows.push({ commit, lane, parentLanes, before: before, after: lanes.slice(), width: 1 })
      }
      let laneCount = 1
      for (const row of rows) laneCount = Math.max(laneCount, row.before.length, row.after.length)
      for (const row of rows) row.width = laneCount
      return rows
    }

    /* One SVG per row, but the geometry is chosen so that rows stack into ONE
       continuous graph: a lane segment always covers the full row box (0..height)
       whenever the lane exists above and below, and only rounds off to the row
       centre where the lane genuinely starts (a branch tip) or ends (a root).
       v0.1.7 started every non-own lane at 0 and every own lane at height/2, which
       left a visible gap between two consecutive commits on the same lane. */
    /* Vertical lane segments for one row. A lane that this row OPENS through an
       edge curve (it was empty above, and the curve lands at the row bottom) must
       NOT also get a vertical segment from the row centre: the two overlapped and
       left a floating hook where the line visibly started in mid-air — reported
       twice by the user as "断开的线/无端点的分叉". The curve alone carries the
       connection, and the next row's segment starts at its top edge. */
    function laneSegments(row, height) {
      const middle = height / 2
      const depth = Math.max(row.before.length, row.after.length)
      const segments = []
      for (let lane = 0; lane < depth; lane += 1) {
        const above = lane < row.before.length ? row.before[lane] : null
        const below = lane < row.after.length ? row.after[lane] : null
        const hasTop = above !== null && above !== undefined
        const hasBottom = below !== null && below !== undefined
        if (hasTop === false && hasBottom === false) continue
        if (hasTop === false && row.parentLanes.indexOf(lane) >= 0) continue
        const y1 = hasTop ? 0 : middle
        const y2 = hasBottom ? height : middle
        if (y1 === y2) continue
        segments.push({ lane: lane, y1: y1, y2: y2 })
      }
      return segments
    }

    /* Memoised: rows come from a useMemo, so a row object is referentially
       stable across re-renders unless the commit list actually changed — the
       26px graph cells then skip re-rendering on every filter keystroke. */
    const GraphCell = memo(function GraphCell(props) {
      const row = props.row
      const height = props.height
      const width = Math.min(Math.max(1, row.width), GRAPH_MAX_LANES) * LANE_WIDTH + 8
      const middle = height / 2
      const children = []
      /* Lanes beyond the cap share the last column: the geometry stays bounded
         and the subject column keeps its room. */
      const x = (lane) => 8 + Math.min(lane, GRAPH_MAX_LANES - 1) * LANE_WIDTH
      const color = (lane) => LANE_COLORS[lane % LANE_COLORS.length]
      for (const segment of laneSegments(row, height)) {
        children.push(E('line', {
          key: 'lane-' + segment.lane,
          'data-lane': String(segment.lane),
          x1: x(segment.lane), y1: segment.y1, x2: x(segment.lane), y2: segment.y2,
          stroke: color(segment.lane), strokeWidth: 2, strokeLinecap: 'round',
        }))
      }
      for (const parentLane of row.parentLanes) {
        if (parentLane === row.lane) continue
        children.push(E('path', {
          key: 'edge-' + parentLane,
          'data-lane': String(parentLane),
          d: 'M ' + x(row.lane) + ' ' + middle + ' C ' + x(row.lane) + ' ' + height + ', ' + x(parentLane) + ' ' + middle + ', ' + x(parentLane) + ' ' + height,
          fill: 'none',
          stroke: color(parentLane),
          strokeWidth: 2,
          strokeLinecap: 'round',
        }))
      }
      const isHead = Array.isArray(row.commit.refs) && row.commit.refs.some((ref) => String(ref).indexOf('HEAD') >= 0)
      children.push(isHead
        ? E('circle', { key: 'dot', 'data-lane': String(row.lane), cx: x(row.lane), cy: middle, r: 3.8, fill: 'none', stroke: color(row.lane), strokeWidth: 2 })
        : E('circle', { key: 'dot', 'data-lane': String(row.lane), cx: x(row.lane), cy: middle, r: 3.6, fill: color(row.lane) }))
      return E('svg', { className: 'board-graph', width: width, height: height, viewBox: '0 0 ' + width + ' ' + height }, children)
    }, (prev, next) => prev.row === next.row && prev.height === next.height)

    /* ============================== composer send ============================== */
    /* "Send to chat": drop a reference chip / short text into the CURRENT
       session's composer, the way typing `@file` there would. The host channel
       is ui-conversation's SessionInput facade (research brief 2026-10-07):
       `ctx.get('conversation').input.for(ctx.get('sessions').scope(id))`. Every
       hop is probed — the services may be absent (a trimmed host) and `for`
       THROWS on a scope without a retained session generation — so a miss
       degrades to a clipboard copy with a toast, never a dead click.

       Two spellings:
       - file/folder → insertReference(): a structured Lexical chip whose model
         serialization is the plain `@path` text (the same thing the @ menu
         inserts; source 'reference', appearance 'file'/'folder').
       - text (short hash, branch name, raw path) → the scoped
         `slash/input-insert-text` bail event, the machine entrance of the same
         pipeline. NOT `inputTriggers...openReference` — that one opens a
         preview and never touches the draft. */

    /* `formatFileMention` (@deepseek-ai/dsh-file-reference/grammar) without the
       require: that package is not on the seed table, so the plugin inlines the
       grammar — trailing `/` for a directory, `@"path"` when whitespace is
       present (a quoted directory keeps its quote open), and `null` for paths
       the editor grammar cannot represent (control characters, quotes). */
    function fileMentionOf(relPath) {
      const isDir = relPath.slice(-1) === '/'
      if (/[\u0000-\u001f\u007f-\u009f"]/u.test(relPath) === true) return null
      if (/\s/u.test(relPath) === false) return '@' + relPath
      return isDir === true ? '@"' + relPath : '@"' + relPath + '"'
    }

    /* Resolve { actx, input } for the current session, or null. `input.for`
       requires a RETAINED Session scope and throws otherwise — that is part of
       its contract (contract/input.ts), so the whole probe rides a try/catch. */
    function composerTargetOf(ctx, sessionId) {
      try {
        if (ctx === undefined || ctx === null || ctx.get === undefined) return null
        if (typeof sessionId !== 'string' || sessionId === '' || sessionId === 'default') return null
        const sessions = ctx.get('sessions')
        const conversation = ctx.get('conversation')
        if (sessions === undefined || sessions === null || conversation === undefined || conversation === null) return null
        if (typeof sessions.scope !== 'function' || conversation.input === undefined || conversation.input === null) return null
        const actx = sessions.scope(sessionId)
        if (actx === undefined || actx === null) return null
        const input = conversation.input.for(actx)
        if (input === undefined || input === null) return null
        return { actx: actx, input: input }
      } catch (error) { void error; return null }
    }

    /* The composer carries TWO text projections (ui-conversation projection.ts):
       detectText feeds TokenSpan coordinates — every chip counts as ONE U+FFFC
       there — while the published InputState.draft is the clipboard projection,
       where a chip expands to its full `@path`. The insert verbs take DETECT
       spans, and selectSpan rejects `end > detectLength` outright (span-map.ts),
       so a tail span built from draft.length is correct only while the draft has
       NO chips. With one in the draft it points past the document end and the
       edit silently fails — exactly the "chip landed, the line-range sentence
       never did" real-machine report against v0.13.5 (and any plain-text send
       into a draft that already holds a chip). Convert instead: subtract every
       occurrence's (clipboard length - 1). */
    function detectTailSpanOf(state) {
      if (state === undefined || state === null || typeof state.draft !== 'string' || typeof state.draftRev !== 'number') return null
      let at = state.draft.length
      const occurrences = Array.isArray(state.occurrences) ? state.occurrences : []
      for (const occ of occurrences) {
        if (occ === null || typeof occ !== 'object') continue
        const width = typeof occ.length === 'number' && occ.length >= 0
          ? occ.length
          : (typeof occ.clipboardText === 'string' ? occ.clipboardText.length : 1)
        at -= Math.max(0, width - 1)
      }
      if (at < 0) return null
      return { start: at, end: at, draftRev: state.draftRev }
    }

    /* apply(actx, input, span) → boolean. The span is an EMPTY span at the draft
       tail in DETECT coordinates (the coordinates the CAS and selectSpan
       compare — see detectTailSpanOf). A false answer is the user typing
       between our read and write — re-read once and retry (the brief's advice:
       one retry, no spinning). The busy phases (adjudicating/submitting) also
       answer false; that lands on the same clipboard fallback, which is the
       honest outcome. */
    function insertIntoComposer(ctx, sessionId, apply) {
      const target = composerTargetOf(ctx, sessionId)
      if (target === null) return false
      for (let attempt = 0; attempt < 2; attempt += 1) {
        let state
        try { state = target.input.state.getSnapshot() } catch (error) { void error; return false }
        const span = detectTailSpanOf(state)
        if (span === null) return false
        let applied = false
        try { applied = apply(target.actx, target.input, span) === true } catch (error) { void error; applied = false }
        if (applied === true) {
          try { target.input.focus() } catch (error) { void error }
          return true
        }
      }
      return false
    }

    /* ============================== diff ============================== */

    function diffLines(patch) {
      const text = typeof patch === 'string' ? patch : ''
      if (text.trim() === '') return []
      const raw = text.split('\n')
      const out = []
      let oldLine = 0
      let newLine = 0
      for (const line of raw) {
        let kind = 'ctx'
        if (line.indexOf('diff --git') === 0 || line.indexOf('index ') === 0 || line.indexOf('--- ') === 0 || line.indexOf('+++ ') === 0 || line.indexOf('new file') === 0 || line.indexOf('deleted file') === 0 || line.indexOf('similarity index') === 0 || line.indexOf('rename ') === 0) {
          kind = 'meta'
        } else if (line.indexOf('@@') === 0) {
          kind = 'hunk'
          const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
          // The @@ header names the FIRST content line (git semantics), but the
          // counters below are PRE-INCREMENTED before they land in a row — so
          // seed one less. Off by one otherwise: v0.13.3's hand-drawn gutter
          // numbered every line one too high (surfaced by the selection core).
          if (match !== null) { oldLine = Number.parseInt(match[1], 10) - 1; newLine = Number.parseInt(match[2], 10) - 1 }
        } else if (line.indexOf('+') === 0) { kind = 'add'; newLine += 1 }
        else if (line.indexOf('-') === 0) { kind = 'del'; oldLine += 1 }
        else if (line.indexOf('\\') === 0) { kind = 'meta' }
        else { oldLine += 1; newLine += 1 }
        out.push({
          kind, text: line,
          oldLine: kind === 'add' || kind === 'meta' || kind === 'hunk' ? null : oldLine,
          newLine: kind === 'del' || kind === 'meta' || kind === 'hunk' ? null : newLine,
        })
      }
      return out
    }

    /* ---- diff selection core
       Pure line-number plumbing for the diff-pane context menu (v0.13.5).
       For a host DiffBlock body (kept as a forward-compat fallback) rows do
       not expose numbers, so the menu replays ROW KINDS in document order from
       the patch's first hunk header; hand-drawn rows carry parsed numbers
       (diffLines above). The review renderer used today (#22) reads its own
       printed numbers instead (reviewRowSpanOf, DOM side below). Kept DOM-free
       between the markers so tests/smoke.mjs can slice the block and drive the
       real implementation. */

    const DIFF_SNIPPET_MAX = 600

    /* First hunk header of a single-file patch → the absolute numbers the
       replay starts from (`@@ -a,b +c,d @@`: a/c are the sides' first lines).
       A patch without any header (binary, mode-only) has no coordinates. */
    function hunkStartOf(patch) {
      const headers = hunkHeadersOf(patch)
      return headers === null ? null : headers[0]
    }

    /* Every hunk header in patch order: a multi-hunk diff restarts BOTH
       counters at each `@@` line, so the replay needs one seed per hunk. */
    function hunkHeadersOf(patch) {
      const text = typeof patch === 'string' ? patch : ''
      if (text.indexOf('@@') < 0) return null
      const headers = []
      const pattern = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/gm
      let match = pattern.exec(text)
      while (match !== null) {
        headers.push({ oldLine: Number.parseInt(match[1], 10), newLine: Number.parseInt(match[2], 10) })
        match = pattern.exec(text)
      }
      return headers.length === 0 ? null : headers
    }

    /* getComputedStyle(el, '::before').content → the row kind DiffBlock
       paints: `- ` del, `+ ` add, two spaces context, nothing for path/gap
       chrome. Browsers quote the value ("+ "); strip quotes before comparing. */
    function beforeContentKind(content) {
      if (typeof content !== 'string') return null
      const value = content.length >= 2 && content.charAt(0) === '"' && content.charAt(content.length - 1) === '"'
        ? content.slice(1, -1)
        : content
      if (value === '- ') return 'del'
      if (value === '+ ') return 'add'
      if (value === '  ') return 'ctx'
      return null
    }

    /* Replay kinds[0..to] (document order), collecting the span covered by
       kinds[from..to]. Each hunk restarts BOTH counters from its own header:
       a chrome row (path/gap, kind null) marks the boundary, and the next
       content row consumes the NEXT header in patch order — the path row at
       the top then the gap rows between hunks. New-side numbers win; a purely
       deleted span reports the OLD numbers with old: true — deleted rows
       exist on that side only. */
    function lineSpanFromKinds(kinds, from, to, headers) {
      if (Array.isArray(kinds) === false || Array.isArray(headers) === false || headers.length === 0) return null
      if (!(from >= 0 && to >= from && to < kinds.length)) return null
      let headerIndex = 0
      let oldLine = 0
      let newLine = 0
      let started = false
      let newFrom = null
      let newTo = null
      let oldFrom = null
      let oldTo = null
      for (let index = 0; index <= to; index += 1) {
        const kind = kinds[index]
        if (kind !== 'del' && kind !== 'add' && kind !== 'ctx') {
          started = false // chrome row: the next content row starts a new hunk
          continue
        }
        if (started === false) {
          if (headerIndex >= headers.length) break // more hunks than headers: stop, don't guess
          const header = headers[headerIndex]
          headerIndex += 1
          oldLine = header.oldLine
          newLine = header.newLine
          started = true
        }
        let oldHit = null
        let newHit = null
        if (kind === 'del') { oldHit = oldLine; oldLine += 1 }
        else if (kind === 'add') { newHit = newLine; newLine += 1 }
        else { oldHit = oldLine; newHit = newLine; oldLine += 1; newLine += 1 }
        if (index >= from) {
          if (oldHit !== null) { oldFrom = oldFrom === null ? oldHit : oldFrom; oldTo = oldHit }
          if (newHit !== null) { newFrom = newFrom === null ? newHit : newFrom; newTo = newHit }
        }
      }
      if (newFrom !== null) return { start: newFrom, end: newTo === null ? newFrom : newTo, old: false }
      if (oldFrom !== null) return { start: oldFrom, end: oldTo === null ? oldFrom : oldTo, old: true }
      return null
    }

    /* The hand-drawn rows already carry parsed numbers: reduce the selected
       row range exactly like lineSpanFromKinds reduces replayed kinds. */
    function rowSpanOfRows(rows, from, to) {
      if (Array.isArray(rows) === false) return null
      if (!(from >= 0 && to >= from && to < rows.length)) return null
      let newFrom = null
      let newTo = null
      let oldFrom = null
      let oldTo = null
      for (let index = from; index <= to; index += 1) {
        const row = rows[index]
        if (row === undefined || row === null) continue
        const newHit = typeof row.newLine === 'number' ? row.newLine : null
        const oldHit = typeof row.oldLine === 'number' ? row.oldLine : null
        if (newHit !== null) { newFrom = newFrom === null ? newHit : newFrom; newTo = newHit }
        if (oldHit !== null) { oldFrom = oldFrom === null ? oldHit : oldFrom; oldTo = oldHit }
      }
      if (newFrom !== null) return { start: newFrom, end: newTo === null ? newFrom : newTo, old: false }
      if (oldFrom !== null) return { start: oldFrom, end: oldTo === null ? oldFrom : oldTo, old: true }
      return null
    }

    /* '7' or '7–9' — the {lines} value the payload templates receive. */
    function linesLabelOf(start, end) {
      return start === end ? String(start) : String(start) + '–' + String(end)
    }

    /* The localized line-span fragment the payload templates embed: new-side
       numbers read plain, old-side numbers say so instead of pretending. */
    function lineSpanLabelOf(t, span) {
      const lines = linesLabelOf(span.start, span.end)
      return fill(t(span.old === true ? 'send.diffOldLines' : 'send.diffNewLines'), { lines: lines })
    }

    /* The self-describing line reference text for one resolved span.
       Commit context carries hash + subject (truncated like the commit send)
       and the HEAD branch; the worktree pane says staged or uncommitted. */
    function diffSpanTextOf(t, context, span, branchName) {
      const lines = lineSpanLabelOf(t, span)
      if (context === null || context === undefined || context.kind !== 'commit') {
        return fill(t('send.diffLinesWorktree'), {
          lines: lines,
          state: t(context !== null && context !== undefined && context.staged === true ? 'send.diffStaged' : 'send.diffUnstaged'),
        })
      }
      const subject = typeof context.subject === 'string' ? context.subject.trim().slice(0, 60) : ''
      return fill(t('send.diffLinesCommit'), {
        lines: lines,
        hash: typeof context.hash === 'string' && context.hash !== '' ? context.hash.slice(0, 7) : '—',
        subject: subject === '' ? '—' : subject,
        branch: typeof branchName === 'string' && branchName !== '' ? branchName : '—',
      })
    }

    /* ---- end diff selection core */

    /* ---------- DOM side of the diff-pane context menu (browser only) ----------
       SSR never calls these: they run inside the pane's onContextMenu, after
       the selection has been captured. A row under a selection endpoint is
       either a review row (data-diff-line on .board-lf-line / .board-lf-splitLine
       / .board-lf-sideLine), a hand-drawn `.board-diff-line`, or a host DiffBlock
       row (a div child of the body whose OWN parent carries `data-diff`). The
       review path reads the printed .board-lf-number cells; the host path gets
       its KIND from the `::before` content the rows are painted with. Both
       rely on component attributes, not hashed CSS-module classes. */

    function savedSelectionOf() {
      try {
        const selection = window.getSelection()
        if (selection === null || selection.rangeCount === 0) return null
        const text = String(selection)
        if (text === '') return null
        return { text: text, range: selection.getRangeAt(0).cloneRange() }
      } catch (error) { void error; return null }
    }

    function selectionRowOf(node) {
      let element = node === null || node === undefined ? null
        : node.nodeType === 3 ? (node.parentElement === null ? null : node.parentElement)
        : node.nodeType === 1 ? node
        : null
      for (let hop = 0; element !== null && element !== undefined && hop < 8; hop += 1) {
        if (element.classList !== undefined && element.classList.contains('board-diff-line') === true) {
          return { kind: 'drawn', row: element, body: element.parentElement }
        }
        /* The review renderer (LineDiff, used by BOTH the inline pane and the
           native preview since #22) stamps every row with data-diff-line and
           carries the real line numbers in .board-lf-number cells. */
        if (element.hasAttribute !== undefined && element.hasAttribute('data-diff-line') === true
          && element.classList !== undefined
          && (element.classList.contains('board-lf-line') === true || element.classList.contains('board-lf-splitLine') === true || element.classList.contains('board-lf-sideLine') === true)) {
          const body = element.closest === undefined ? null : element.closest('.board-lf-body')
          if (body !== null) return { kind: 'review', row: element, body: body }
        }
        const parent = element.parentElement
        if (parent !== null && parent.getAttribute !== undefined && parent.hasAttribute('data-diff') === false) {
          const root = parent.parentElement
          if (root !== null && root.getAttribute !== undefined && root.hasAttribute('data-diff') === true) {
            return { kind: 'host', row: element, body: parent }
          }
        }
        element = parent
      }
      return null
    }

    /* The rendered rows of a DiffBlock body, with the kind each one paints.
       The (never-rendered at this panel's maxLines) fold toggle is a button,
       not a div — skipped so it cannot shift the row indexes. */
    function hostRowKinds(body) {
      const children = body === null || body === undefined ? [] : body.children
      const rows = []
      const kinds = []
      for (let index = 0; index < children.length; index += 1) {
        const child = children[index]
        if (child === null || child === undefined || child.tagName === 'BUTTON') continue
        rows.push(child)
        let kind = null
        try { kind = beforeContentKind(window.getComputedStyle(child, '::before').content) } catch (error) { void error; kind = null }
        kinds.push(kind)
      }
      return { rows: rows, kinds: kinds }
    }

    /* The review renderer's rows carry their printed numbers already: read
       them straight off the selected rows (unified: old then new; split with
       wrap: the two cells; split without wrap: one side per column). This is
       simpler and more accurate than replaying kinds, and it follows the
       SPLIT view, where one row is two files' lines. */
    function reviewRowSpanOf(body, fromRow, toRow) {
      if (body === null || body === undefined) return null
      const rows = Array.prototype.slice.call(body.querySelectorAll('[data-diff-line]'))
      const fromIndex = rows.indexOf(fromRow)
      const toIndex = rows.indexOf(toRow)
      if (fromIndex < 0 || toIndex < 0) return null
      let newFrom = null
      let newTo = null
      let oldFrom = null
      let oldTo = null
      const read = (node) => {
        const text = node === undefined || node === null ? '' : String(node.textContent).trim()
        if (text === '') return null
        const value = Number.parseInt(text, 10)
        return Number.isFinite(value) ? value : null
      }
      for (let index = Math.min(fromIndex, toIndex); index <= Math.max(fromIndex, toIndex); index += 1) {
        const row = rows[index]
        const numbers = row.querySelectorAll('.board-lf-number')
        let oldLine = null
        let newLine = null
        if (row.classList.contains('board-lf-sideLine') === true) {
          const side = row.closest === undefined ? null : row.closest('[data-diff-side]')
          const value = read(numbers[0])
          if (side !== null && side.getAttribute('data-diff-side') === 'left') oldLine = value
          else newLine = value
        } else {
          oldLine = read(numbers[0])
          newLine = read(numbers[1])
        }
        if (oldLine !== null) { oldFrom = oldFrom === null ? oldLine : oldFrom; oldTo = oldLine }
        if (newLine !== null) { newFrom = newFrom === null ? newLine : newFrom; newTo = newLine }
      }
      if (newFrom !== null) return { start: newFrom, end: newTo === null ? newFrom : newTo, old: false }
      if (oldFrom !== null) return { start: oldFrom, end: oldTo === null ? oldFrom : oldTo, old: true }
      return null
    }

    /* { kind: 'lines', span } for a selection inside ONE diff body, or
       { kind: 'snippet' } when the rows are there but the numbers cannot be
       reconstructed. null (rows missing entirely) means "not a diff
       selection": the menu keeps its old behaviour. */
    function resolveDiffSelection(patch, saved) {
      if (saved === null || saved === undefined || saved.text === '' || saved.range === null || saved.range === undefined) return null
      const from = selectionRowOf(saved.range.startContainer)
      const to = selectionRowOf(saved.range.endContainer)
      if (from === null || to === null) return null
      if (from.kind !== to.kind || from.body !== to.body) return { kind: 'snippet', text: saved.text }
      let span = null
      if (from.kind === 'review') {
        span = reviewRowSpanOf(from.body, from.row, to.row)
      } else if (from.kind === 'drawn') {
        const rows = diffLines(patch)
        const all = from.body === null || from.body === undefined ? [] : Array.prototype.slice.call(from.body.querySelectorAll('.board-diff-line'))
        const fromIndex = all.indexOf(from.row)
        const toIndex = all.indexOf(to.row)
        if (fromIndex >= 0 && toIndex >= 0) span = rowSpanOfRows(rows, Math.min(fromIndex, toIndex), Math.max(fromIndex, toIndex))
      } else {
        const headers = hunkHeadersOf(patch)
        if (headers !== null) {
          const collected = hostRowKinds(from.body)
          const fromIndex = collected.rows.indexOf(from.row)
          const toIndex = collected.rows.indexOf(to.row)
          if (fromIndex >= 0 && toIndex >= 0) {
            span = lineSpanFromKinds(collected.kinds, Math.min(fromIndex, toIndex), Math.max(fromIndex, toIndex), headers)
          }
        }
      }
      if (span === null) return { kind: 'snippet', text: saved.text }
      return { kind: 'lines', span: span, text: saved.text }
    }


    /* The inline pane body and the native preview tab share ONE renderer:
       LineDiff is the ported official ReviewTab/FileDiff and carries the
       split / wrap toolbar (issue #22). The former host DiffBlock body only
       had wrap / copy, so turning the external hand-off off silently dropped
       the 分栏 switch the user had asked for. One renderer also keeps both
       diff surfaces visually identical. */
    function DiffBody(props) {
      return E(LineDiff, {
        patch: props.patch,
        loading: props.loading,
        t: props.t,
        onOpenFile: props.onOpenFile,
        onOpenFileBlocked: props.onOpenFileBlocked,
        onActiveFile: props.onActiveFile,
      })
    }

    /* ---- external preview diff (v0.14.3): a faithful port of the review view ----
       ReviewTab + FileDiff (ui-deliverables) are the reference; every building
       block that package imports from the platform seed is reused here
       verbatim: Menu / PathLabel / Tooltip / the split, wrap, inspect and
       chevron icons, useCodeHighlighter, languageForPath, and the file-diff
       alias tokens. Only the layer the official bundle boundary hides — the
       row layout, the hunk parser, the review-store-free state — lives in
       this file, and it follows the source file by file: header anatomy and
       CSS from ReviewTab.tsx + ReviewTab.module.css, rows/hunks/highlights
       from FileDiff.tsx + FileDiff.module.css. When ui-deliverables
       re-exports FileDiff (see the host-follow note in AGENTS.md), this whole
       block retires in favor of a plain import of the deliverables
       package's re-exported FileDiff. */

    /* One hunk in the shape FileDiff consumes: {oldStart, oldLines, newStart,
       newLines, lines[]} where lines keep their +/-/space prefix. oldLines and
       newLines are COUNTED from content (git omits the count when it is 1),
       exactly what the reconstructed @@ header needs. */
    function parseHunks(body) {
      const text = typeof body === 'string' ? body : ''
      const out = []
      let current = null
      for (const line of text.split('\n')) {
        if (line.indexOf('@@') === 0) {
          const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
          if (match !== null) {
            if (current !== null && current.lines.length > 0) out.push(current)
            current = { oldStart: Number.parseInt(match[1], 10), newStart: Number.parseInt(match[3], 10), oldLines: 0, newLines: 0, lines: [] }
            continue
          }
        }
        if (current === null) continue
        const marker = line.charAt(0)
        if (marker === '+' || marker === '-' || marker === ' ' || line === '') {
          current.lines.push(line)
          if (marker === '+') current.newLines += 1
          else if (marker === '-') current.oldLines += 1
          else { current.oldLines += 1; current.newLines += 1 }
        } else if (line.indexOf('\\') === 0) {
          current.lines.push(line)
        }
      }
      if (current !== null && current.lines.length > 0) out.push(current)
      /* The patch's trailing newline parses as one empty context line; the
         review drops it, and so does this. */
      for (const hunk of out) {
        const last = hunk.lines[hunk.lines.length - 1]
        if (last === '' && hunk.lines.length > 1) {
          hunk.lines.pop()
          hunk.oldLines -= 1
          hunk.newLines -= 1
        }
      }
      return out
    }

    /* ---- patch path core ---- */
    /* git quotes a diff header path when core.quotePath is true (the default)
       and the name holds non-ASCII bytes, C-escaping each UTF-8 byte as octal:
       `"b/5-\345\216\237..."`. Taking that literal made the sidebar ask the
       host for a path that does not exist (issue #31). Decode the quoted form
       first, then strip the a/ b/ prefix. Octal runs are decoded as bytes, not
       code points, so the original UTF-8 name comes back intact. */
    function unquotePatchPath(value) {
      const text = String(value === undefined || value === null ? '' : value)
      if (text.length < 2 || text.charAt(0) !== '"' || text.charAt(text.length - 1) !== '"') return text
      const body = text.slice(1, -1)
      let out = ''
      let bytes = []
      const flushBytes = () => {
        if (bytes.length === 0) return
        try { out += new TextDecoder().decode(Uint8Array.from(bytes)) } catch (error) { out += String.fromCharCode.apply(null, bytes) }
        bytes = []
      }
      for (let index = 0; index < body.length; index += 1) {
        const char = body.charAt(index)
        if (char !== '\\') { flushBytes(); out += char; continue }
        const next = body.charAt(index + 1)
        if (next === '') { flushBytes(); out += '\\'; break }
        if (next >= '0' && next <= '7') {
          let digits = ''
          let cursor = index + 1
          while (digits.length < 3 && cursor < body.length) {
            const digit = body.charAt(cursor)
            if (digit < '0' || digit > '7') break
            digits += digit
            cursor += 1
          }
          bytes.push(Number.parseInt(digits, 8))
          index = cursor - 1
          continue
        }
        flushBytes()
        const escapes = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', a: '\u0007', '\\': '\\', '"': '"' }
        out += Object.prototype.hasOwnProperty.call(escapes, next) ? escapes[next] : next
        index += 1
      }
      flushBytes()
      return out
    }
    /* ---- end patch path core ---- */

    /* One file segment of a (possibly multi-file) patch: path, hunks, ±
       counts, and the file-level facts FileDiff's notes need. */
    function splitPatchFiles(patch) {
      const text = typeof patch === 'string' ? patch : ''
      if (text.trim() === '') return []
      const segments = []
      let current = null
      for (const line of text.split('\n')) {
        if (line.indexOf('diff --git ') === 0) {
          if (current !== null) segments.push(current)
          current = { path: '', meta: [], body: [], binary: false, created: false, removed: false }
          continue
        }
        if (current === null) continue
        if (line.indexOf('+++ ') === 0) {
          const raw = unquotePatchPath(line.slice(4))
          current.path = raw === '/dev/null' ? current.path : raw.replace(/^b\//, '')
        } else if (current.path === '' && line.indexOf('--- ') === 0) {
          const raw = unquotePatchPath(line.slice(4))
          if (raw !== '/dev/null') current.path = raw.replace(/^a\//, '')
        }
        if (line.indexOf('Binary files') === 0 || line.indexOf('Binary file') === 0) current.binary = true
        if (line.indexOf('new file mode') === 0) current.created = true
        if (line.indexOf('deleted file mode') === 0) current.removed = true
        if (line.indexOf('diff --git ') === 0 || line.indexOf('index ') === 0 || line.indexOf('--- ') === 0 || line.indexOf('+++ ') === 0 || line.indexOf('new file') === 0 || line.indexOf('deleted file') === 0 || line.indexOf('similarity index') === 0 || line.indexOf('rename ') === 0 || line.indexOf('old mode') === 0 || line.indexOf('new mode') === 0) current.meta.push(line)
        else current.body.push(line)
      }
      if (current !== null) segments.push(current)
      const out = []
      for (const segment of segments) {
        const hunks = parseHunks(segment.body.join('\n'))
        let adds = 0
        let dels = 0
        for (const hunk of hunks) {
          for (const line of hunk.lines) {
            if (line.indexOf('+') === 0) adds += 1
            else if (line.indexOf('-') === 0) dels += 1
          }
        }
        if (segment.path === '' && hunks.length === 0 && segment.binary === false) continue
        out.push({ path: segment.path, binary: segment.binary, created: segment.created, removed: segment.removed, hunks: hunks, adds: adds, dels: dels })
      }
      return out
    }

    /* ---- pure ports of FileDiff.tsx's exported row functions ---- */

    /* Number a hunk's lines: context lines count on both sides, deletions on
       the old side, additions on the new side. */
    function hunkRows(hunk) {
      let oldNo = hunk.oldStart
      let newNo = hunk.newStart
      return hunk.lines.map((line) => {
        const body = line.slice(1)
        if (line.indexOf('+') === 0) return { kind: 'add', old: undefined, new: newNo++, text: body }
        if (line.indexOf('-') === 0) return { kind: 'del', old: oldNo++, new: undefined, text: body }
        return { kind: 'context', old: oldNo++, new: newNo++, text: body }
      })
    }

    /* Pair a hunk's lines for the side-by-side view: each run of deletions is
       aligned with the run of additions that follows it, row by row, and
       context lines sit on both sides. */
    function splitRows(hunk) {
      const rows = []
      let dels = []
      let adds = []
      const flush = () => {
        for (let at = 0; at < Math.max(dels.length, adds.length); at += 1) {
          const left = dels[at]
          const right = adds[at]
          rows.push(Object.assign(left === undefined ? {} : { left: left }, right === undefined ? {} : { right: right }))
        }
        dels = []
        adds = []
      }
      for (const row of hunkRows(hunk)) {
        if (row.kind === 'del') dels.push({ no: row.old, text: row.text, kind: 'del' })
        else if (row.kind === 'add') adds.push({ no: row.new, text: row.text, kind: 'add' })
        else {
          flush()
          rows.push({ left: { no: row.old, text: row.text, kind: 'context' }, right: { no: row.new, text: row.text, kind: 'context' } })
        }
      }
      flush()
      return rows
    }

    /* The hunks to draw, cut at LINEDIFF_MAX_LINES lines in total. */
    const LINEDIFF_MAX_LINES = 5000
    function renderedHunks(hunks) {
      let budget = LINEDIFF_MAX_LINES
      const kept = []
      for (const hunk of hunks) {
        if (budget === 0) return { hunks: kept, truncated: true }
        kept.push(hunk.lines.length <= budget ? hunk : Object.assign({}, hunk, { lines: hunk.lines.slice(0, budget) }))
        budget -= Math.min(budget, hunk.lines.length)
      }
      return { hunks: kept, truncated: hunks.some((hunk, at) => kept[at] !== hunk) }
    }

    function hunkHeader(hunk) {
      return '@@ -' + String(hunk.oldStart) + ',' + String(hunk.oldLines) + ' +' + String(hunk.newStart) + ',' + String(hunk.newLines) + ' @@'
    }

    /* Per-hunk, per-side Shiki alignment (the FileDiff rule): each side's
       lines join into ONE fragment so multi-line grammars hold, and the
       per-line spans map back by line number. */
    function hunkSideSpans(rows, side, highlighter) {
      if (highlighter === undefined) return undefined
      const source = []
      for (const row of rows) {
        const no = row[side]
        if (no === undefined) continue
        source.push({ no: no, text: row.text })
      }
      if (source.length === 0) return new Map()
      const highlighted = highlighter(source.map((line) => line.text).join('\n'))
      if (highlighted === undefined) return undefined
      const map = new Map()
      source.forEach((line, index) => { map.set(line.no, highlighted[index] || []) })
      return map
    }

    function hunkHighlights(hunk, highlighter) {
      const rows = hunkRows(hunk)
      return { old: hunkSideSpans(rows, 'old', highlighter), new: hunkSideSpans(rows, 'new', highlighter) }
    }

    /* split/wrap preferences are habits, not tab state — one localStorage
       home, the same policy as the tree folds. */
    const LINEDIFF_KEY = 'dsh-git-board.linediff.v1'
    function readLineDiffPrefs() {
      try {
        const raw = window.localStorage.getItem(LINEDIFF_KEY)
        const parsed = raw === null ? null : JSON.parse(raw)
        return parsed !== null && typeof parsed === 'object'
          ? { split: parsed.split === true, wrap: parsed.wrap === true }
          : { split: false, wrap: false }
      } catch (error) { void error }
      return { split: false, wrap: false }
    }
    function writeLineDiffPrefs(prefs) {
      try { window.localStorage.setItem(LINEDIFF_KEY, JSON.stringify(prefs)) } catch (error) { void error }
    }

    /* The changes view mode (flat vs by directory) is a habit too, not tab
       state: one localStorage home read on mount, so moving between
       repositories or reopening the panel keeps the view the user chose
       instead of snapping back to flat (v0.21.2). */
    const CHANGES_GROUP_KEY = 'dsh-git-board.groupBy.v1'
    function readChangesGroupBy() {
      try {
        return window.localStorage.getItem(CHANGES_GROUP_KEY) === 'dir' ? 'dir' : 'flat'
      } catch (error) { void error }
      return 'flat'
    }
    function rememberChangesGroupBy(value) {
      try { window.localStorage.setItem(CHANGES_GROUP_KEY, value === 'dir' ? 'dir' : 'flat') } catch (error) { void error }
    }

    /* The seed blocks the official review uses, resolved once. Every consumer
       null-checks: a host whose primitives predate an export keeps working
       through the hand-drawn fallbacks (labels instead of icons, a plain
       select instead of Menu). */
    const SeedMenu = UIPrimitives !== null && typeof UIPrimitives.Menu === 'function' ? UIPrimitives.Menu : null
    const SeedPathLabel = UIPrimitives !== null && typeof UIPrimitives.PathLabel === 'function' ? UIPrimitives.PathLabel : null
    const SeedTooltip = UIPrimitives !== null && typeof UIPrimitives.Tooltip === 'function' ? UIPrimitives.Tooltip : null
    const SeedIcons = UIPrimitives !== null ? UIPrimitives : {}

    function DiffText(props) {
      return E('span', { className: 'board-lf-text', 'data-diff-code': props.spans === undefined ? undefined : '' },
        props.spans === undefined || props.spans === null || props.spans.length === 0
          ? (props.text === '' ? ' ' : props.text)
          : props.spans.map((span, at) => E('span', { key: at, style: span.style }, span.text)))
    }

    /* The unified row: old number, new number, sign, text (FileDiff's .line). */
    function UnifiedLine(props) {
      const row = props.row
      const spans = props.spans
      return E('div', { className: 'board-lf-line board-lf-' + row.kind, 'data-diff-line': row.kind },
        E('span', { className: 'board-lf-number' }, row.old === undefined ? '' : String(row.old)),
        E('span', { className: 'board-lf-number' }, row.new === undefined ? '' : String(row.new)),
        E('span', { className: 'board-lf-sign' }, row.kind === 'add' ? '+' : row.kind === 'del' ? '\u2212' : ' '),
        /* The guards are load-bearing (FileDiff.tsx uses `highlighted?.new?.get`):
           highlightLines returns undefined for unknown or not-yet-loaded
           grammars, so the first frame (and every plain-text file) renders
           with spans === undefined until the grammar store bumps a re-render.
           Without the guard the slot entry crashes and 0.2.x unmounts the
           whole preview pane (blank "Git 预览"). */
        E(DiffText, { text: row.text, spans: row.kind === 'add'
          ? (spans.new === undefined ? undefined : spans.new.get(row.new))
          : (spans.old === undefined ? undefined : spans.old.get(row.old)) }))
    }

    /* The wrapped split row: two cells, each its own number + text. */
    function SplitLine(props) {
      const row = props.row
      const spans = props.spans
      const kind = row.left !== undefined && row.left.kind === 'del' ? 'del' : row.right !== undefined && row.right.kind === 'add' ? 'add' : 'context'
      return E('div', { className: 'board-lf-splitLine', 'data-diff-line': kind },
        E('span', { className: 'board-lf-cell ' + (row.left === undefined ? 'board-lf-empty' : 'board-lf-' + row.left.kind) },
          E('span', { className: 'board-lf-number' }, row.left === undefined ? '' : String(row.left.no)),
          E(DiffText, { text: row.left === undefined ? '' : row.left.text, spans: row.left === undefined || spans.old === undefined ? undefined : spans.old.get(row.left.no) })),
        E('span', { className: 'board-lf-cell ' + (row.right === undefined ? 'board-lf-empty' : 'board-lf-' + row.right.kind) },
          E('span', { className: 'board-lf-number' }, row.right === undefined ? '' : String(row.right.no)),
          E(DiffText, { text: row.right === undefined ? '' : row.right.text, spans: row.right === undefined || spans.new === undefined ? undefined : spans.new.get(row.right.no) })))
    }

    /* The no-wrap split: two columns that scroll together (FileDiff's
       SplitColumns). The sync mirrors the source's offset-record loop. */
    function SplitColumns(props) {
      const hunks = props.hunks
      const highlights = props.highlights
      const paired = useMemo(() => hunks.map((hunk) => ({ header: hunkHeader(hunk), rows: splitRows(hunk) })), [hunks])
      const leftRef = useRef(null)
      const rightRef = useRef(null)
      const offsets = useRef({ left: { x: 0, y: 0 }, right: { x: 0, y: 0 } })
      const follow = (side) => (event) => {
        const peer = side === 'left' ? rightRef : leftRef
        const other = peer.current
        if (other === null) return
        for (const axis of ['scrollLeft', 'scrollTop']) {
          const value = event.currentTarget[axis]
          const key = axis === 'scrollLeft' ? 'x' : 'y'
          if (offsets.current[side][key] === value) continue
          offsets.current[side][key] = value
          other[axis] = value
          offsets.current[side === 'left' ? 'right' : 'left'][key] = other[axis]
        }
      }
      return E('div', { className: 'board-lf-columns' },
        ['left', 'right'].map((side) => E('div', {
          key: side,
          className: 'board-lf-column',
          'data-diff-side': side,
          ref: side === 'left' ? leftRef : rightRef,
          onScroll: follow(side),
        }, paired.map((hunk, position) => E('section', { key: position, className: 'board-lf-hunk' },
          E('div', { className: 'board-lf-hunkHeader', 'data-diff-hunk-header': '' }, hunk.header),
          hunk.rows.map((row, at) => {
            const cell = row[side]
            const spans = cell === undefined ? undefined : highlights[position][side === 'left' ? 'old' : 'new']
            return E('div', {
              key: at,
              className: 'board-lf-sideLine ' + (cell === undefined ? 'board-lf-empty' : 'board-lf-' + cell.kind),
            },
              E('span', { className: 'board-lf-number' }, cell === undefined ? '' : String(cell.no)),
              E(DiffText, { text: cell === undefined ? '' : cell.text, spans: cell === undefined || spans === undefined ? undefined : spans.get(cell.no) }))
          }))))))
    }

    /* One toolbar button in the review's tool style; Tooltip-wrapped when the
       seed provides it, a title attribute otherwise. */
    function LineDiffTool(props) {
      const inner = E('button', {
        type: 'button',
        className: 'board-lf-tool',
        'aria-pressed': props.pressed,
        'aria-label': props.label,
        'data-review-tool': props.tool,
        /* A tool with no door behind it renders disabled AND explains itself
           through the wrapper title — a disabled button swallows its own. */
        disabled: props.disabled === true,
        onClick: props.disabled === true ? undefined : props.onClick,
      }, props.children)
      if (SeedTooltip === null) {
        return E('span', { title: props.title === undefined ? props.label : props.title }, inner)
      }
      return E(SeedTooltip, { label: props.label, side: 'bottom', delayMs: 500 }, inner)
    }

    /* Render boundary around the preview body (issue #16): a throw inside the
       diff rows used to bubble past every plugin component into the host's
       slot boundary, which unmounts the whole tab — the user sees a silently
       blank "Git 预览" pane. With the boundary the panel keeps its chrome and
       shows one line of explanation instead. React only supports error
       boundaries as classes; this stays a module-level pure class (no hooks,
       no context) so the no-build client rules are untouched. */
    class RenderBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { failed: false }
      }
      static getDerivedStateFromError() {
        return { failed: true }
      }
      componentDidCatch(error) {
        try { console.error('[dsh-git-board] preview render failed:', error) } catch (_) { /* diagnostics must never rethrow */ }
      }
      render() {
        if (this.state.failed === true) return E('div', { className: 'board-preview-boundary' }, this.props.message)
        return this.props.children
      }
    }

    /* The external preview's diff view: the official review's header (file
       selector + counts + split/wrap/open tools) over the official row
       anatomy, fed by the plugin's own patch text instead of the host's
       workspace-changes events. */
    function LineDiff(props) {
      const t = props.t
      const files = useMemo(() => splitPatchFiles(props.patch), [props.patch])
      const [active, setActive] = useState(0)
      const [prefs, setPrefs] = useState(readLineDiffPrefs)
      useEffect(() => { writeLineDiffPrefs(prefs) }, [prefs])
      const [menuOpen, setMenuOpen] = useState(false)
      const index = active < files.length ? active : 0
      const file = files[index]
      /* The pane header and the right-sidebar hand-off must name the file the
         body is actually showing, not the row that opened the pane: a
         multi-file patch lets the selector switch files in place (issue #28). */
      useEffect(() => {
        if (file === undefined || typeof props.onActiveFile !== 'function') return
        props.onActiveFile(file.path)
      }, [file, props.onActiveFile])
      const language = useMemo(() => (languageForPathSeed === null || file === undefined || file.path === '') ? undefined : languageForPathSeed(file.path), [file])
      const highlighter = useCodeHighlighterSeed === null ? undefined : useCodeHighlighterSeed(language)
      const cut = useMemo(() => {
        if (file === undefined) return { hunks: [], truncated: false, maps: [] }
        const result = renderedHunks(file.hunks)
        return { hunks: result.hunks, truncated: result.truncated, maps: result.hunks.map((hunk) => hunkHighlights(hunk, highlighter)) }
      }, [file, highlighter])
      const hasAdditions = file !== undefined && file.hunks.some((hunk) => hunk.lines.some((line) => line.indexOf('+') === 0))
      const hasDeletions = file !== undefined && file.hunks.some((hunk) => hunk.lines.some((line) => line.indexOf('-') === 0))
      const oneSided = hasAdditions !== hasDeletions
      const split = prefs.split === true && oneSided !== true
      const wrap = prefs.wrap === true
      if (props.loading === true) return E('div', { className: 'board-lf-root' }, E('p', { className: 'board-lf-status', role: 'status' }, t('diff.loading')))
      if (file === undefined) return E('div', { className: 'board-lf-root' }, E('p', { className: 'board-lf-status' }, t('diff.empty')))
      /* header: selector + counts + tools (ReviewTab anatomy) */
      const counts = file.binary === true
        ? E('span', { className: 'board-lf-label' }, t('diff.binary'))
        : E('span', { className: 'board-lf-counts' },
            E('span', { className: 'board-lf-added' }, fill(t('lf.added'), { count: String(file.adds) })),
            E('span', { className: 'board-lf-deleted' }, fill(t('lf.deleted'), { count: String(file.dels) })))
      const selectorButton = E('button', {
        type: 'button',
        className: 'board-lf-selectorButton',
        'aria-haspopup': 'menu',
        'aria-expanded': menuOpen,
        'aria-label': t('lf.selectFile'),
        title: file.path,
        'data-review-file': file.path,
        onClick: () => { setMenuOpen((value) => !value) },
      },
        SeedPathLabel === null ? file.path : E(SeedPathLabel, { path: file.path }),
        SeedIcons.IconChevronDownOutlineRegular === undefined ? '\u25be' : E(SeedIcons.IconChevronDownOutlineRegular, { size: 12 }))
      const selector = files.length > 1
        ? (SeedMenu === null
            ? E('select', {
                className: 'board-lf-selectorFallback',
                value: String(index),
                'aria-label': t('lf.selectFile'),
                onChange: (event) => { setActive(Number(event.target.value)) },
              }, files.map((entry, at) => E('option', { key: at, value: String(at) }, entry.path + '  +' + String(entry.adds) + ' -' + String(entry.dels))))
            : E(SeedMenu, {
                className: 'board-lf-selector',
                open: menuOpen,
                autoFocus: true,
                portal: true,
                align: 'start',
                dense: true,
                onClose: () => { setMenuOpen(false) },
                anchor: selectorButton,
                items: files.map((entry, at) => ({
                  id: String(at),
                  label: E('span', { className: 'board-lf-item' },
                    E('span', { className: 'board-lf-itemPath' }, entry.path),
                    E('span', { className: 'board-lf-itemCounts' },
                      E('span', { className: 'board-lf-added' }, fill(t('lf.added'), { count: String(entry.adds) })),
                      E('span', { className: 'board-lf-deleted' }, fill(t('lf.deleted'), { count: String(entry.dels) })))),
                })),
                selectedId: String(index),
                onSelect: (id) => { setActive(Number(id)); setMenuOpen(false) },
              }))
        : E('span', { className: 'board-lf-selectorStatic', title: file.path },
            SeedPathLabel === null ? file.path : E(SeedPathLabel, { path: file.path }))
      return E('div', { className: 'board-lf-root' },
        E('div', { className: 'board-lf-header' },
          selector,
          counts,
          E('span', { className: 'board-lf-tools' },
            E(LineDiffTool, {
              tool: 'split', pressed: split, label: t(split === true ? 'lf.unified' : 'lf.split'),
              onClick: () => { setPrefs((now) => Object.assign({}, now, { split: now.split !== true })) },
            }, SeedIcons.IconCompareSplitOutlineRegular === undefined ? E(Icon, { name: 'split', size: 13 }) : E(SeedIcons.IconCompareSplitOutlineRegular, { className: 'board-lf-compareIcon' })),
            E(LineDiffTool, {
              tool: 'wrap', pressed: wrap, label: t(wrap === true ? 'lf.nowrap' : 'lf.wrap'),
              onClick: () => { setPrefs((now) => Object.assign({}, now, { wrap: now.wrap !== true })) },
            }, SeedIcons.IconWrapFillRegular === undefined || SeedIcons.IconNowrapFillRegular === undefined
              ? E(Icon, { name: 'wrap', size: 13 })
              : (wrap === true ? E(SeedIcons.IconNowrapFillRegular) : E(SeedIcons.IconWrapFillRegular))),
            props.onOpenFile === undefined ? null : E(LineDiffTool, {
              tool: 'open-file', label: t('preview.openFile'),
              onClick: props.onOpenFile,
              disabled: props.onOpenFileBlocked !== undefined && props.onOpenFileBlocked !== null,
              title: props.onOpenFileBlocked === undefined ? undefined : props.onOpenFileBlocked,
            }, SeedIcons.IconInspectOutlineRegular === undefined ? E(Icon, { name: 'file', size: 13 }) : E(SeedIcons.IconInspectOutlineRegular)),
          )),
        file.binary === true
          ? E('p', { className: 'board-lf-status' }, t('diff.binary'))
          : E('div', { className: 'board-lf-body', 'data-review-view': split === true ? 'split' : 'unified', 'data-review-wrap': wrap === true ? '' : undefined },
              file.created === true ? E('p', { className: 'board-lf-note' }, t('lf.created')) : null,
              file.removed === true ? E('p', { className: 'board-lf-note' }, t('lf.removedFile')) : null,
              cut.truncated === true ? E('p', { className: 'board-lf-note' }, fill(t('lf.truncated'), { count: String(LINEDIFF_MAX_LINES) })) : null,
              split === true && wrap !== true
                ? E(SplitColumns, { hunks: cut.hunks, highlights: cut.maps })
                : cut.hunks.map((hunk, position) => {
                    const paired = split === true ? splitRows(hunk) : null
                    // The wrapped branch must iterate the SAME row list it indexes
                    // (issue #16): splitRows pairs del/add runs, so its length is
                    // max(dels, adds) per run — strictly less than hunkRows'
                    // per-line count whenever anything pairs. Indexing paired with
                    // hunkRows' indices handed SplitLine an undefined row and took
                    // the whole panel down (no boundary above it). Each paired
                    // entry is already { left, right } — exactly SplitLine's shape.
                    const rows = split === true ? paired : hunkRows(hunk)
                    return E('section', { key: position, className: 'board-lf-hunk' },
                      E('div', { className: 'board-lf-hunkHeader', 'data-diff-hunk-header': '' }, hunkHeader(hunk)),
                      rows.map((row, at) => split === true
                        ? E(SplitLine, { key: at, row: row, spans: cut.maps[position] })
                        : E(UnifiedLine, { key: at, row: row, spans: cut.maps[position] })))
                  })))
    }

    /* The leading glyph of a change row (v0.14): the host's FileTypeIcon —
       classifyFileType runs inside when given a path. Directories (the
       trailing slash an `ls-files --directory` row carries) ask for the
       folder kind explicitly, since their basename is empty. A host without
       the seed module returns null and the row keeps its status letter as the
       only leading mark. Sizing follows the status letter's box (14px, the
       .board-row line height). */
    function FileTypeGlyph(props) {
      if (UIPrimitives === null || typeof UIPrimitives.FileTypeIcon !== 'function') return null
      const path = typeof props.path === 'string' ? props.path : ''
      if (path === '') return null
      return E(UIPrimitives.FileTypeIcon, path.slice(-1) === '/'
        ? { kind: 'folder', size: 14, className: 'board-file-icon' }
        : { path: path, size: 14, className: 'board-file-icon' })
    }

    /* Non-Git workspace mode, published by Panel and read by the native right
       sidebar title chip. Keyed by session + workspace so two seats on two
       different sessions never inherit each other's standalone state; the
       publishing panel clears its key on unmount. */
    const standaloneStore = (() => {
      const activeKeys = new Map()
      const listeners = new Set()
      const keyOf = (sessionId, cwd) => String(sessionId === undefined || sessionId === null ? '' : sessionId)
        + '\n' + String(cwd === undefined || cwd === null ? '' : cwd)
      return {
        set: (sessionId, cwd, active) => {
          const key = keyOf(sessionId, cwd)
          const next = active === true
          if ((activeKeys.get(key) === true) === next) return
          if (next) activeKeys.set(key, true)
          else activeKeys.delete(key)
          for (const listener of Array.from(listeners)) {
            try { listener() } catch (error) { void error }
          }
        },
        has: (sessionId, cwd) => {
          if (activeKeys.get(keyOf(sessionId, cwd)) === true) return true
          /* A chip rendered before its workspace resolved still owns the
             answer for its session; never borrow another session's mode. */
          if (cwd === undefined || cwd === null || cwd === '') {
            const prefix = keyOf(sessionId, '')
            for (const key of activeKeys.keys()) {
              if (key.indexOf(prefix) === 0) return true
            }
          }
          return false
        },
        subscribe: (listener) => {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
      }
    })()

    /* ============================== ui kit ============================== */

    const ICONS = {
      /* Lucide Icons (ISC): git-branch, folder-git-2, git-branch-plus.
         Kept on Lucide's 24px grid so the curves and node spacing stay exact;
         attribution and the ISC notice live in THIRD_PARTY_NOTICES.md. */
      branch: { viewBox: '0 0 24 24', weight: 2, paths: ['M15 6a9 9 0 0 0-9 9V3', { circle: [18, 6, 3] }, { circle: [6, 18, 3] }] },
      repo: {
        viewBox: '0 0 24 24', weight: 2,
        paths: [
          'M18 19a5 5 0 0 1-5-5v8',
          'M9 20H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H20a2 2 0 0 1 2 2v5',
          { circle: [13, 12, 2] },
          { circle: [20, 19, 2] },
        ],
      },
      commit: ['M8 5.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5Z', 'M8 1.5v4', 'M8 10.5v4'],
      refresh: ['M13 8a5 5 0 1 1-1.6-3.7', 'M13 3v3h-3'],
      /* Sync icons redrawn after the VS Code SCM trio (user request, 2026-10-10:
         the colour-coding alone was too abstract). All three share the SAME
         ground rail at the bottom (the local side) and differ only in the
         arrow, so the shape alone tells the actions apart:
           fetch — a BROKEN stem: the references come down, nothing is merged;
           pull  — a solid stem pointing down: the remote lands here;
           push  — a solid stem pointing up: the local goes out. */
      fetch: [{ d: 'M8 1.5v8.3', dash: '2.4 2.6' }, { d: 'M4.6 6.4 8 9.8l3.4-3.4' }, { d: 'M3 13h10', w: 2 }],
      cloud: { viewBox: '0 0 24 24', weight: 2, paths: ['M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z'] },
      pull: ['M8 2v7.8', 'M4.6 6.4 8 9.8l3.4-3.4', 'M3 13h10'],
      push: ['M8 9.8V2.2', 'M4.6 5.6 8 2.2l3.4 3.4', 'M3 13h10'],
      plus: ['M8 3v10', 'M3 8h10'],
      minus: ['M3 8h10'],
      undo: ['M5 6H2V3', 'M2.5 6.5a5.5 5.5 0 1 1 1.8 5'],
      /* The topbar undo entry is a MENU of recent undoable operations, not the
         undo verb itself (issue #44). At 13px the curved undo arrow and the
         refresh arrow read as the same ring + bent tip, so the menu gets a
         clock: "recent" is the meaning, and undo keeps its own glyph. */
      recent: ['M8 3.3a4.7 4.7 0 1 0 0 9.4a4.7 4.7 0 1 0 0-9.4', 'M8 8V5.2', 'M8 8h2.3'],
      chevron: ['M5 6.5 8 9.5l3-3'],
      close: ['M4 4l8 8', 'M12 4l-8 8'],
      star: ['M8 2.2l1.8 3.8 4 .5-2.9 2.7.8 4-3.7-2.1-3.7 2.1.8-4L2.2 6.5l4-.5z'],
      folder: ['M2 4.5h4l1.2 1.5H14v6.5H2z'],
      file: ['M4 2h5l3 3v9H4z', 'M9 2v3h3'],
      workbench: ['M2.5 2.5h11v11h-11z', 'M2.5 7h11', 'M5 4.8h6', 'M5 9.6h4', 'M5 11.4h6'],
      branchBoard: ['M4.5 3v10', 'M4.5 9.5c0-2.5 6.5-1.5 6.5-4', 'M11 3.5a1.5 1.5 0 1 0 0 3a1.5 1.5 0 1 0 0-3', 'M4.5 11a1.5 1.5 0 1 0 0 3a1.5 1.5 0 1 0 0-3', 'M9 10.5h4.5', 'M9 12.8h3.5'],
      /* diff follows the codicon-diff anatomy: a document whose right half
         carries a + above a −, so it reads as "what changed" and not just
         "a file". newBranch is the branch glyph with a small + at the new
         growth tip (codicon git-branch-create's idea at 16px). */
      diff: ['M3.5 2h6l3.5 3.5V14h-9.5z', 'M9.5 2v3.5H13', 'M8 6.2v3', 'M6.5 7.7h3', 'M6.5 11h3'],
      branchCreate: {
        viewBox: '0 0 24 24', weight: 2,
        paths: ['M6 3v12', 'M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6', 'M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6', 'M15 6a9 9 0 0 0-9 9', 'M18 15v6', 'M21 18h-6'],
      },
      trash: ['M3 5h10', 'M6.5 5V3.5h3V5', 'M4.5 5l.6 8.5h5.8L11.5 5', 'M6.8 7v4', 'M9.2 7v4'],
      checkout: ['M3 8h7', 'M7.5 5.5 10 8l-2.5 2.5', 'M13 3.5v9'],
      compare: ['M4 4h7', 'M4 12h7', 'M6.5 1.5 4 4l2.5 2.5', 'M9.5 9.5 12 12l-2.5 2.5'],
      stash: ['M2.5 3.5h11V6h-11z', 'M3.5 6v6.5h9V6', 'M6.5 8.5h3'],
      tag: ['M2.5 7.5 7.5 2.5h6v6l-5 5z', 'M10.5 5.5h.01'],
      // A real gear: the toothed contour plus the centre hole, borrowed from the
      // official product icon set (ui-primitives IconSettingsOutlineMedium, same
      // 16x16 grid and currentColor stroke) because the previous entry was a
      // centre dot with eight rays — a sunburst, not a settings control.
      settings: ['M13.0107 7.79377C12.9505 7.89401 12.9205 7.94413 12.9205 7.99951C12.9205 8.0549 12.9505 8.10502 13.0106 8.20528L13.9849 9.83006C14.045 9.93029 14.0751 9.9804 14.0751 10.0358C14.0751 10.0911 14.045 10.1413 13.9849 10.2415L13.0037 11.8777C12.9468 11.9726 12.9184 12.0201 12.8725 12.0461C12.8267 12.072 12.7713 12.072 12.6607 12.072H10.6704C10.5598 12.072 10.5045 12.072 10.4586 12.098C10.4128 12.1239 10.3843 12.1714 10.3274 12.2662L9.33825 13.9142C9.28133 14.009 9.25287 14.0564 9.20703 14.0823C9.16118 14.1083 9.10588 14.1083 8.99529 14.1083H7.00486C6.89426 14.1083 6.83896 14.1083 6.79312 14.0823C6.74727 14.0564 6.71881 14.009 6.6619 13.9142L5.67273 12.2662C5.61581 12.1714 5.58735 12.1239 5.54151 12.098C5.49566 12.072 5.44036 12.072 5.32977 12.072H3.33945C3.2288 12.072 3.17347 12.072 3.12761 12.0461C3.08176 12.0201 3.0533 11.9726 2.9964 11.8777L2.0152 10.2415C1.9551 10.1413 1.92505 10.0911 1.92505 10.0358C1.92505 9.9804 1.9551 9.93029 2.0152 9.83006L2.98951 8.20528C3.04963 8.10502 3.07969 8.0549 3.07969 7.99951C3.07968 7.94413 3.04961 7.89401 2.98946 7.79377L2.01529 6.17011C1.95514 6.06987 1.92507 6.01975 1.92507 5.96437C1.92506 5.90899 1.95512 5.85886 2.01524 5.7586L2.9964 4.1224C3.0533 4.0275 3.08176 3.98005 3.12761 3.95408C3.17347 3.92811 3.2288 3.92811 3.33945 3.92811H5.32977C5.44036 3.92811 5.49566 3.92811 5.54151 3.90216C5.58735 3.87621 5.61581 3.82879 5.67273 3.73397L6.6619 2.08599C6.71881 1.99116 6.74727 1.94375 6.79312 1.9178C6.83896 1.89185 6.89426 1.89185 7.00486 1.89185H8.99529C9.10588 1.89185 9.16118 1.89185 9.20703 1.9178C9.25287 1.94375 9.28133 1.99116 9.33825 2.08599L10.3274 3.73397C10.3843 3.82879 10.4128 3.87621 10.4586 3.90216C10.5045 3.92811 10.5598 3.92811 10.6704 3.92811H12.6607C12.7713 3.92811 12.8267 3.92811 12.8725 3.95408C12.9184 3.98005 12.9468 4.0275 13.0037 4.1224L13.9849 5.7586C14.045 5.85886 14.0751 5.90899 14.0751 5.96437C14.0751 6.01975 14.045 6.06987 13.9849 6.17011L13.0107 7.79377Z', 'M8 9.75012C8.9665 9.75012 9.75 8.96662 9.75 8.00012C9.75 7.03362 8.9665 6.25012 8 6.25012C7.0335 6.25012 6.25 7.03362 6.25 8.00012C6.25 8.96662 7.0335 9.75012 8 9.75012Z'],
      more: ['M3.6 8h0.01', 'M8 8h0.01', 'M12.4 8h0.01'],
      eye: ['M1.5 8S4.1 3.8 8 3.8 14.5 8 14.5 8 11.9 12.2 8 12.2 1.5 8 1.5 8Z', 'M8 6.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3Z'],
      eyeOff: ['M1.6 8S4.2 4 8 4c1 0 1.9.2 2.7.6', 'M13 5.6c.9 1.1 1.5 2.4 1.5 2.4S11.9 12 8 12c-.9 0-1.7-.2-2.4-.5', 'M2.6 2.6l10.8 10.8'],
      up: ['M8 12.6V3.6', 'M4.6 7 8 3.6 11.4 7'],
      down: ['M8 3.4v9', 'M4.6 9 8 12.4 11.4 9'],
      grip: ['M5.6 4.6h4.8', 'M5.6 8h4.8', 'M5.6 11.4h4.8'],
      filter: ['M2 3.6h12l-4.6 5.2v4.2l-2.8-1.4V8.8z'],
      check: ['M3.2 8.4 6.4 11.6 12.8 4.6'],
      /* Cross-repository overview (issue #37): four panes in a 2x2 frame, the
         shape VS Code's multi-root SCM view and most workspace switchers use. */
      grid: ['M2.6 2.6h4.4v4.4H2.6z', 'M9 2.6h4.4v4.4H9z', 'M2.6 9h4.4v4.4H2.6z', 'M9 9h4.4v4.4H9z'],
      copy: ['M5.5 5.5h8v8h-8z', 'M10.5 5.5v-3h-8v8h3'],
      // dock actions (official right sidebar): lift a panel out, drop it back into
      // the dock, split the pane, and the full-screen pair reuses expand/collapse.
      float: ['M2.5 6.5v7h7v-3', 'M6 10 13.2 2.8', 'M9.4 2.8h3.8v3.8'],
      /* "Open in the right sidebar": a dock outline with the destination pane
         marked and an arrow crossing into it. The official seed only ships a
         LEFT-panel glyph; this one has to read as the right-hand dock. */
      panelRight: ['M2.5 3h11v10h-11z', 'M9.5 3v10', 'M5 8h3.2', 'M6.8 6.5 8.3 8l-1.5 1.5'],
      dock: ['M2.5 3h11v10h-11z', 'M8 5.2v5.6', 'M5.4 8.2 8 10.8l2.6-2.6'],
      split: ['M2.5 3h11v10h-11z', 'M8 3v10'],
      expand: ['M4.5 6.2 8 9.7l3.5-3.5', 'M3 12.4h10'],
      collapse: ['M4.5 9.8 8 6.3l3.5 3.5', 'M3 3.6h10'],
      // "Send to chat": a paper plane — the shared glyph of the three context
      // menus that drop a reference / hash / branch name into the composer.
      send: ['M14.3 1.7 1.7 7.4l4.9 1.9 1.9 4.9L14.3 1.7Z', 'M6.6 9.3 14.3 1.7'],
    }

    function Icon(props) {
      const size = props.size === undefined ? 14 : props.size
      const iconDef = ICONS[props.name] === undefined ? ICONS.commit : ICONS[props.name]
      const lucide = iconDef !== null && typeof iconDef === 'object' && !Array.isArray(iconDef) && Array.isArray(iconDef.paths)
      const shape = lucide ? iconDef.paths : iconDef
      const weight = lucide ? iconDef.weight : props.name === 'more' ? 2.6 : props.name === 'grip' ? 1.6 : 1.4
      /* A shape entry is either a plain `d` string or { d, w, dash } for
         per-path overrides — fetch's broken stem needs a real stroke-dasharray
         (hand-drawn gaps were being re-filled by the round line caps at 15px),
         and its ground rail carries a heavier stroke like the VS Code original. */
      return E('svg', {
        className: 'board-icon', width: size, height: size, viewBox: lucide ? iconDef.viewBox : '0 0 16 16',
        fill: 'none', stroke: 'currentColor', strokeWidth: weight,
        strokeLinecap: 'round', strokeLinejoin: 'round',
      }, shape.map((entry, index) => {
        const path = typeof entry === 'string' ? { d: entry } : entry
        if (Array.isArray(path.circle)) {
          return E('circle', { key: index, cx: path.circle[0], cy: path.circle[1], r: path.circle[2] })
        }
        return E('path', {
          key: index, d: path.d,
          strokeWidth: path.w === undefined ? undefined : path.w,
          strokeDasharray: path.dash === undefined ? undefined : path.dash,
        })
      }))
    }

    /* Menus are laid out INSIDE the panel on purpose: dsh-better-sidebar's bottom
       workbench declares contain: layout style, and layout containment makes that
       element the containing block for position:fixed descendants. A viewport-
       anchored menu inside a 300px-tall panel is therefore laid out against the
       panel with viewport coordinates, lands outside it and looks exactly like
       'right click does nothing'. Anchors become panel-relative offsets clamped to
       the panel box, and the menu scrolls when it is taller than the room left. */
    function ContextMenu(props) {
      const ref = useRef(null)
      const cardRef = useRef(null)
      const closeRef = useRef(props.onClose)
      const [position, setPosition] = useState({ left: props.anchor.x, top: props.anchor.y })
      /* The open submenu: { items, top, flip } or null. Hover-driven — moving
         onto a different parent row swaps or closes it, so no timers are
         needed. Horizontal placement is pure CSS against the wrapper. */
      const [sub, setSub] = useState(null)
      useEffect(() => { closeRef.current = props.onClose })
      // Layout effect: the clamp below runs before the browser paints, so the menu
      // never flashes at its raw (possibly out-of-panel) anchor position.
      useLayoutEffect(() => {
        const element = cardRef.current
        if (element === null) return
        const rect = element.getBoundingClientRect()
        const width = props.boundsWidth === undefined ? 0 : props.boundsWidth
        const height = props.boundsHeight === undefined ? 0 : props.boundsHeight
        let left = props.anchor.x
        let top = props.anchor.y
        if (width > 0) left = Math.max(4, Math.min(left, width - rect.width - 4))
        if (height > 0 && top + rect.height > height - 4) top = Math.max(4, top - rect.height)
        setPosition({ left: left, top: top })
      }, [props.anchor.x, props.anchor.y, props.boundsWidth, props.boundsHeight])
      useEffect(() => {
        const onDown = (event) => {
          if (ref.current !== null && ref.current.contains(event.target)) return
          closeRef.current()
        }
        const onKey = (event) => { if (event.key === 'Escape') closeRef.current() }
        /* pointerdown, not mousedown: the list pointer-down handlers call
           preventDefault(), which suppresses the COMPATIBILITY mouse events
           (mousedown included) — a capture-phase mousedown listener then never
           fires and the menu stayed open when the next press landed on a list
           blank (user report). pointerdown always dispatches. */
        const timer = setTimeout(() => document.addEventListener('pointerdown', onDown, true), 0)
        document.addEventListener('keydown', onKey)
        return () => {
          clearTimeout(timer)
          document.removeEventListener('pointerdown', onDown, true)
          document.removeEventListener('keydown', onKey)
        }
      }, [])
      /* Hover onto a parent row opens its submenu flush with the row's right
         edge (VS Code's SCM ▸ pattern); when the panel has no room to the
         right the submenu flips to the left edge. Only the TOP level opens
         submenus — hovering rows inside the submenu never re-enters here. */
      const openSub = (item, inSub, event) => {
        if (inSub === true || Array.isArray(item.items) !== true || item.items.length === 0) return
        const card = cardRef.current
        if (card === null) return
        const cardRect = card.getBoundingClientRect()
        const itemRect = event.currentTarget.getBoundingClientRect()
        const bounds = props.boundsWidth === undefined ? 0 : props.boundsWidth
        /* Direction only — the flush offset is CSS (`left:100%` / `right:100%`
           against the wrapper, whose width IS the parent card), so the seam is
           zero no matter how wide the submenu actually renders. */
        const flip = bounds > 0 && position.left + cardRect.width + 220 > bounds - 4
        setSub({ items: item.items, flip: flip, top: Math.max(0, itemRect.top - cardRect.top - 4) })
      }
      const renderItem = (item, index, inSub) => {
        if (item === null) return E('div', { key: 'sep-' + index, className: 'board-menu-sep' })
        const hasSub = inSub !== true && Array.isArray(item.items) === true && item.items.length > 0
        return E('button', {
          key: item.id + '-' + index + (inSub === true ? '-sub' : ''),
          type: 'button',
          title: item.disabled === true && item.reason !== undefined ? item.reason : '',
          className: 'board-menu-item'
            + (item.danger === true ? ' board-menu-danger' : '')
            + (item.disabled === true ? ' board-menu-disabled' : '')
            + (item.active === true ? ' board-menu-item-active' : ''),
          // The row keeps its id on the DOM so a `⋯ 更多` entry is addressable
          // (the rail's own buttons do the same; probes click through either).
          'data-action': item.id === undefined ? undefined : item.id,
          disabled: item.disabled === true,
          onMouseEnter: (event) => openSub(item, inSub, event),
          onClick: (event) => {
            if (hasSub === true) return // a submenu parent opens on hover; the click must not close the menu
            closeRef.current(); item.run(event)
          },
        },
          item.icon === undefined ? null : E('span', { className: 'board-menu-icon board-tone-' + (item.tone === undefined ? 'secondary' : item.tone) }, E(Icon, { name: item.icon, size: 13 })),
          E('span', { className: 'board-menu-label' }, item.label),
          hasSub === true ? E('span', { className: 'board-menu-chevron' }, E(Icon, { name: 'chevron', size: 10 })) : null)
      }
      /* Two boxes on purpose (dsh 0.1.7-rc.2 menu-material contract): the outer
         card owns the material (a `::before` painted on its own layer, so the
         backdrop filter never becomes the containing block or backdrop root of
         the rows) and the inner box owns the scroll. `data-menu-material` is the
         theme's hook for the dark-menu stroke rebind — the same hook the shipped
         MenuSurface sets. Everything stays a plain `position: absolute` box
         inside `.board-root`: panel-internal positioning is an invariant (13), and
         a portal to `document.body` would land outside the panel. The submenu is
         a second card inside the same wrapper, so outside-click and Escape cover
         both without extra wiring. */
      return E('div', { className: 'board-menu-wrap', ref: ref, style: { left: position.left + 'px', top: position.top + 'px' } },
        E('div', { className: 'board-menu', ref: cardRef, 'data-menu-material': 'translucent' },
          E('div', { className: 'board-menu-scroll' },
            props.body === undefined
              ? (Array.isArray(props.items) ? props.items : []).map((item, index) => renderItem(item, index, false))
              : props.body)),
        sub === null ? null : E('div', { className: 'board-menu board-menu-sub', 'data-menu-material': 'translucent', style: sub.flip === true ? { right: '100%', top: sub.top + 'px' } : { left: '100%', top: sub.top + 'px' } },
          E('div', { className: 'board-menu-scroll' },
            sub.items.map((item, index) => renderItem(item, index, true)))))
    }

    /* Searchable picker body shared by the panel header switchers and the
       composer pills. It owns no positioning: the panel renders it as a
       ContextMenu body, the composer inside its own .board-cs-menu. Repositories
       are a flat, filtered list; branches keep their slash namespace as a
       collapsible tree, and a non-empty query opens every folder so a match
       is never hidden behind a fold. */
    function SearchPicker(props) {
      const t = props.t
      const mode = props.mode === 'branch' ? 'branch' : 'repo'
      const [needle, setNeedle] = useState('')
      const [folded, setFolded] = useState({})
      const [active, setActive] = useState(0)
      const inputRef = useRef(null)
      const listRef = useRef(null)
      useEffect(() => {
        const input = inputRef.current
        if (input !== null && typeof input.focus === 'function') input.focus({ preventScroll: true })
      }, [])
      const query = needle.trim().toLowerCase()
      const matches = (value) => query === '' || String(value === undefined || value === null ? '' : value).toLowerCase().indexOf(query) >= 0
      const rows = []
      if (mode === 'repo') {
        const repos = Array.isArray(props.repos) ? props.repos : []
        for (const repo of repos) {
          const name = repo.name === undefined || repo.name === null ? baseNameOf(repo.path) : String(repo.name)
          if (query !== '' && matches(name) === false && matches(repo.path) === false && matches(repo.sub) === false && matches(repo.branch) === false) continue
          rows.push({ key: 'repo:' + String(repo.path), kind: 'repo', repo: repo, name: name })
        }
      } else {
        const entries = (Array.isArray(props.branches) ? props.branches : []).filter((entry) => matches(entry.name))
        const root = { folders: new Map(), leaves: [] }
        for (const entry of entries) {
          const parts = String(entry.name).split('/')
          let node = root
          for (let index = 0; index < parts.length - 1; index += 1) {
            const key = parts[index]
            if (node.folders.has(key) === false) node.folders.set(key, { folders: new Map(), leaves: [] })
            node = node.folders.get(key)
          }
          node.leaves.push({ entry: entry, label: parts[parts.length - 1] })
        }
        const countLeaves = (node) => node.leaves.length + Array.from(node.folders.values()).reduce((sum, child) => sum + countLeaves(child), 0)
        const walk = (node, prefix, depth) => {
          for (const name of Array.from(node.folders.keys()).sort()) {
            const id = prefix === '' ? name : prefix + '/' + name
            const open = query !== '' || folded[id] !== true
            rows.push({ key: 'dir:' + id, kind: 'folder', id: id, name: name, depth: depth, count: countLeaves(node.folders.get(name)), open: open })
            if (open === true) walk(node.folders.get(name), id, depth + 1)
          }
          for (const leaf of node.leaves) {
            const entry = leaf.entry
            const worktree = entry.worktree !== null && entry.worktree !== undefined
            const busy = typeof props.busyName === 'string' && props.busyName !== ''
            rows.push({
              key: 'branch:' + String(entry.name), kind: 'branch', entry: entry, label: leaf.label, depth: depth,
              disabled: worktree === true || busy === true, worktree: worktree,
            })
          }
        }
        walk(root, '', 0)
      }
      const selectable = rows.filter((row) => row.kind !== 'folder' && row.disabled !== true)
      const activeIndex = selectable.length === 0 ? -1 : Math.min(active, selectable.length - 1)
      const activeRow = activeIndex < 0 ? null : selectable[activeIndex]
      const activeKey = activeRow === null ? '' : activeRow.key
      useEffect(() => {
        const host = listRef.current
        if (host === null || activeKey === '') return
        const found = Array.from(host.querySelectorAll('[data-pick-key]')).find((row) => row.getAttribute('data-pick-key') === activeKey)
        if (found !== undefined && typeof found.scrollIntoView === 'function') found.scrollIntoView({ block: 'nearest' })
      }, [activeKey])
      const pickRow = (row) => {
        if (row === null || row.disabled === true || typeof props.onPick !== 'function') return
        if (row.kind === 'repo') props.onPick(row.repo.path, row.repo)
        else if (row.kind === 'branch') props.onPick(row.entry.name, row.entry)
      }
      const onKeyDown = (event) => {
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          if (typeof props.onClose === 'function') props.onClose()
          return
        }
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          if (selectable.length === 0) return
          event.preventDefault()
          event.stopPropagation()
          setActive((value) => {
            const current = Math.min(value, selectable.length - 1)
            return event.key === 'ArrowDown' ? (current + 1) % selectable.length : (current - 1 + selectable.length) % selectable.length
          })
          return
        }
        if (event.key === 'Enter') {
          event.preventDefault()
          event.stopPropagation()
          pickRow(activeRow)
        }
      }
      const currentRepo = mode === 'repo' && props.current !== undefined && props.current !== null ? String(props.current) : ''
      const currentBranch = mode === 'branch' && props.current !== undefined && props.current !== null ? String(props.current) : ''
      const rowClass = (row) => 'board-pick-row'
        + (activeKey === row.key ? ' board-pick-row-active' : '')
        + ((currentRepo !== '' && row.kind === 'repo' && String(row.repo.path) === currentRepo) ? ' board-pick-row-current' : '')
        + ((currentBranch !== '' && row.kind === 'branch' && String(row.entry.name) === currentBranch) ? ' board-pick-row-current' : '')
        + (row.disabled === true ? ' board-pick-row-disabled' : '')
      const rowsView = rows.map((row) => {
        if (row.kind === 'folder') {
          return E('button', {
            key: row.key, type: 'button',
            className: 'board-pick-folder' + (row.open !== true ? ' board-pick-folder-closed' : ''),
            style: { paddingLeft: (6 + row.depth * 14) + 'px' },
            onClick: () => { if (query !== '') return; setFolded((previous) => Object.assign({}, previous, { [row.id]: row.open === true })) },
          },
            E('span', { className: 'board-pick-chevron' + (row.open === true ? ' board-pick-chevron-open' : '') }, E(Icon, { name: 'chevron', size: 10 })),
            E(Icon, { name: 'folder', size: 12 }),
            E('span', { className: 'board-pick-name' }, row.name),
            E('span', { className: 'board-pick-count' }, String(row.count)))
        }
        if (row.kind === 'repo') {
          return E('button', {
            key: row.key, type: 'button', className: rowClass(row), 'data-pick-key': row.key,
            title: row.repo.path,
            onMouseEnter: () => { const index = selectable.indexOf(row); if (index >= 0) setActive(index) },
            onClick: () => pickRow(row),
          },
            E(Icon, { name: 'folder', size: 13 }),
            E('span', { className: 'board-pick-main' },
              E('span', { className: 'board-pick-name' }, row.name),
              row.repo.sub !== undefined && row.repo.sub !== null && row.repo.sub !== '' && row.repo.sub !== row.name
                ? E('span', { className: 'board-pick-sub' }, row.repo.sub)
                : null),
            row.repo.branch === undefined || row.repo.branch === null || row.repo.branch === ''
              ? null
              : E('span', { className: 'board-pick-badge' }, row.repo.branch))
        }
        const entry = row.entry
        const head = entry.head === true
        const worktreeNote = row.worktree === true
          ? (props.worktreeNote === undefined ? t('branches.worktree') : props.worktreeNote)
          : null
        return E('button', {
          key: row.key, type: 'button',
          className: rowClass(row) + (head === true ? ' board-pick-row-head' : ''),
          'data-pick-key': row.key,
          style: { paddingLeft: (6 + row.depth * 14) + 'px' },
          disabled: row.disabled === true,
          title: String(entry.name) + (worktreeNote === null ? '' : ' · ' + worktreeNote),
          onMouseEnter: () => { const index = selectable.indexOf(row); if (index >= 0) setActive(index) },
          onClick: () => pickRow(row),
        },
          E('span', { className: 'board-pick-icon board-tone-' + (head === true ? 'warn' : 'accent') }, E(Icon, { name: head === true ? 'star' : 'branch', size: 12 })),
          E('span', { className: 'board-pick-name' }, row.label),
          worktreeNote === null ? null : E('span', { className: 'board-pick-note' }, worktreeNote),
          entry.ahead > 0 ? E('span', { className: 'board-pick-count' }, '↑' + String(entry.ahead)) : null,
          entry.behind > 0 ? E('span', { className: 'board-pick-count' }, '↓' + String(entry.behind)) : null)
      })
      return E('div', { className: 'board-pick board-pick-' + mode },
        E('div', { className: 'board-pick-search' },
          E('input', {
            ref: inputRef,
            className: 'board-input board-input-compact board-pick-input',
            value: needle,
            spellCheck: false,
            placeholder: mode === 'repo' ? t('repo.filter') : t('branches.filter'),
            'aria-label': mode === 'repo' ? t('repo.filter') : t('branches.filter'),
            onChange: (event) => { setNeedle(event.target.value); setActive(0) },
            onKeyDown: onKeyDown,
          })),
        E('div', { className: 'board-pick-list', ref: listRef, role: 'listbox' },
          rowsView.length === 0 ? E('div', { className: 'board-pick-empty' }, t('picker.empty')) : rowsView),
        mode === 'repo' ? E(ManualRepoEntry, { t: t, onOpen: props.onOpenRepo, onClose: props.onClose }) : null)
    }

    /* Lets the user choose which actions the rail shows and in which order. The
       list is drag-sortable and arrow-sortable (the arrows also work with a
       keyboard); visibility is a per-action toggle, not a delete, so a hidden
       action keeps its position. */
    /* The plugin's settings card on the plugin detail page (slot
       `plugins.bundle.config`, keyed by the PACKAGE name). It edits visibility
       one switch at a time; ordering lives in the panel's gear editor because
       that is the surface with drag and keyboard move controls.

       The seat exists even when the form is not ready, so the card distinguishes
       loading from "this host serves no settings". */
    function RailSettingsCard(props) {
      const t = props.t
      const [tick, setTick] = useState(0)
      const [pending, setPending] = useState({})
      const [note, setNote] = useState('')
      /* The three AI-commit settings are free text, so they are drafted locally
         and written on blur / Enter — one write per edit, never one per keystroke. */
      const [textDraft, setTextDraft] = useState({})
      /* Picker data (issue #7): the model catalog once per mount, and the
         reasoning efforts of whichever model the settings currently name.
         null = not answered yet; an empty array = answered with nothing. Both
         degrade the row to its plain text field, never to an error — a
         hand-typed value keeps working because routing accepts unlisted ids. */
      const [pickers, setPickers] = useState({ catalog: null, efforts: null })
      /* The user's latest intent per field, written SYNCHRONOUSLY. React state is
         not enough: two clicks inside one frame would both read the pre-click
         snapshot, so the second click recomputed the same target and the toggle
         was lost (measured: a fast double click on one switch netted one step
         instead of returning to where it started). */
      const intent = useRef({})
      const timers = useRef(new Set())
      const dirty = useRef(new Map())
      const pendingFlush = useRef(null)
      const bump = () => setTick((value) => value + 1)
      /* Writes the Host answers ok for can still be lost when several overlap its
         persist cycle: measured on this surface, 16 switches toggled 55ms apart
         left 3 fields at their old value in the row Config while every request
         answered 200, and the same 16 at 500ms apart all landed. So a switch is
         only "done" when the accepted document agrees — checked once after the
         burst settles, re-issued once, and otherwise rolled back and reported. */
      const reconcile = (field, want, attempt) => {
        const timer = setTimeout(() => {
          timers.current.delete(timer)
          let hostValue
          try {
            const snapshot = scope === null || scope === undefined ? null : scope.getSnapshot()
            hostValue = snapshot !== null && snapshot !== undefined && snapshot.value !== null && typeof snapshot.value === 'object' ? snapshot.value[field] : undefined
          } catch (error) { hostValue = undefined }
          if (hostValue === want) return
          if (attempt === 0) {
            const again = writeRailField(field, want, scope)
            if (again.sent === true) {
              if (again.settled !== undefined) void again.settled.then(() => { reconcile(field, want, 1) })
              else reconcile(field, want, 1)
              return
            }
          }
          delete intent.current[field]
          setPending((now) => { const copy = Object.assign({}, now); delete copy[field]; return copy })
          setNote(t('settings.rail.writeFailed'))
        }, 600)
        timers.current.add(timer)
      }
      const rollbackFields = (fields) => {
        for (const field of fields) {
          delete intent.current[field]
          setPending((now) => { const copy = Object.assign({}, now); delete copy[field]; return copy })
        }
      }
      /* One atomic mutation for the whole burst. Sixteen separate writes 55ms
         apart lost 3 fields inside the Host's persist cycle while every request
         answered 200 (the same sixteen 500ms apart all landed), so the fix is to
         stop producing a burst: collect the fields the user touched and submit
         them together, at most one mutation per window. */
      const commitTextField = (field, max) => {
        const accepted = values[field] === undefined || values[field] === null ? '' : String(values[field])
        const shown = Object.prototype.hasOwnProperty.call(textDraft, field) ? textDraft[field] : accepted
        const wanted = shown.slice(0, max)
        if (wanted === accepted) return
        const outcome = writeRailFields([{ op: 'set', path: [field], value: wanted }], scope)
        if (outcome.sent !== true) {
          setNote(t(outcome.reason === 'read-only' ? 'settings.rail.readonly' : 'settings.rail.writeFailed'))
          return
        }
        if (outcome.settled === undefined) return
        void outcome.settled.then((ok) => {
          if (ok !== true) { setNote(t('settings.rail.writeFailed')); return }
          /* The accepted document now carries it: drop the draft so the control
             shows the Host's own value again. */
          setTextDraft((now) => { const copy = Object.assign({}, now); delete copy[field]; return copy })
        })
      }
      /* A picker row writes on CHANGE (a select has no blur-edit cycle): the
         optimistic value lands in the same textDraft the text rows use, so the
         control does not snap back to the accepted document for the round trip
         the host needs to echo the write. */
      const commitSelectField = (field, value) => {
        if (readOnly === true) { setNote(t('settings.rail.readonly')); return }
        setTextDraft((now) => Object.assign({}, now, { [field]: value }))
        const outcome = writeRailFields([{ op: 'set', path: [field], value: value }], scope)
        if (outcome.sent !== true) {
          setTextDraft((now) => { const copy = Object.assign({}, now); delete copy[field]; return copy })
          setNote(t(outcome.reason === 'read-only' ? 'settings.rail.readonly' : 'settings.rail.writeFailed'))
          return
        }
        if (outcome.settled === undefined) return
        void outcome.settled.then((ok) => {
          if (ok !== true) {
            setTextDraft((now) => { const copy = Object.assign({}, now); delete copy[field]; return copy })
            setNote(t('settings.rail.writeFailed'))
            return
          }
          /* The accepted document now carries it: drop the draft so the control
             shows the Host's own value again — the same contract a text row's
             blur commit keeps. */
          setTextDraft((now) => { const copy = Object.assign({}, now); delete copy[field]; return copy })
        })
      }
      const textRow = (field, labelKey, hintKey, max, multiline) => {
        const accepted = values[field] === undefined || values[field] === null ? '' : String(values[field])
        const shown = Object.prototype.hasOwnProperty.call(textDraft, field) ? textDraft[field] : accepted
        const id = 'board-' + field
        const common = {
          id: id, className: 'board-input board-settings-input', value: shown, spellCheck: false,
          disabled: readOnly === true, placeholder: t(hintKey), 'aria-labelledby': id + '-label',
          onChange: (event) => setTextDraft((now) => Object.assign({}, now, { [field]: event.target.value })),
          onBlur: () => commitTextField(field, max),
        }
        if (multiline === true) common.onKeyDown = (event) => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) commitTextField(field, max) }
        else common.onKeyDown = (event) => { if (event.key === 'Enter') commitTextField(field, max) }
        return E('div', { className: 'board-settings-text', key: field },
          E('label', { id: id + '-label', className: 'board-settings-text-label', htmlFor: id }, t(labelKey)),
          multiline === true ? E('textarea', Object.assign({ rows: 3 }, common)) : E('input', Object.assign({ type: 'text' }, common)),
          shown.length >= max ? E('div', { className: 'board-settings-error' }, fill(t('settings.commit.tooLong'), { n: String(max) })) : null)
      }
      /* A picker row: same shell as a text row, but a <select>. `children` are
         the options (built by the caller); a stored value the list does not
         carry is injected as its own option, because a controlled select whose
         value matches no option renders blank and the setting would LOOK lost. */
      const selectRow = (field, labelKey, value, children, disabled, hint) => {
        const id = 'board-' + field
        return E('div', { className: 'board-settings-text', key: field },
          E('label', { id: id + '-label', className: 'board-settings-text-label', htmlFor: id }, t(labelKey)),
          E('select', {
            id: id, className: 'board-input board-settings-input', value: value, disabled: disabled === true,
            'aria-labelledby': id + '-label',
            onChange: (event) => commitSelectField(field, event.target.value),
          }, children),
          hint === null ? null : E('div', { className: 'board-settings-subnote' }, hint))
      }
      /* Collapsible sections, HAND-DRAWN. The official disclosure row was ruled
         out the same way the sibling dsh-gitbash-shell ruled it out (v0.38.0 -
         0.38.3): the ui-primitives module shape this plugin's restricted require
         returns does not expose it, so a borrowed component silently degrades to
         a flat title+stack pile. One button + one conditional draws the whole
         thing: the header row always renders, the body only while open, and all
         sections ship collapsed. State lives with the other hooks, above every
         early return, so a status flip cannot reorder them. */
      const embedded = props.embedded === true
      const [folds, setFolds] = useState({})
      const toggleFold = (key) => {
        setFolds((previous) => Object.assign({}, previous, { [key]: embedded === true ? (previous[key] === false) : !(previous[key] === true) }))
      }
      const fold = (titleKey, ...body) => {
        const open = embedded === true ? folds[titleKey] !== false : folds[titleKey] === true
        return E('div', { className: 'board-fold' },
          E('button', {
            type: 'button',
            className: 'board-foldHead',
            'aria-expanded': open ? 'true' : 'false',
            onClick: () => toggleFold(titleKey),
          },
            E('span', { className: 'board-foldChevron' + (open ? ' board-foldChevronOpen' : ''), 'aria-hidden': 'true' }, '▸'),
            E('span', { className: 'board-foldTitle' }, t(titleKey))),
          open ? E('div', { className: 'board-stack' }, body) : null)
      }
      /* ---- conversation checkpoint management (settings card) ---- */
      const [cpConfig, setCpConfig] = useState(null)
      const [cpDraft, setCpDraft] = useState({ maxCheckpoints: '', retentionDays: '' })
      const [cpLoading, setCpLoading] = useState(true)
      const [cpBusy, setCpBusy] = useState(false)
      const [cpNote, setCpNote] = useState(null)
      const [cpConfirmAll, setCpConfirmAll] = useState(false)
      const loadCheckpointConfig = async () => {
        setCpLoading(true)
        try {
          const data = await request('rollbackConfigGet', {})
          const max = data !== null && typeof data === 'object' && typeof data.maxCheckpoints === 'number' ? data.maxCheckpoints : 24
          const days = data !== null && typeof data === 'object' && typeof data.retentionDays === 'number' ? data.retentionDays : 30
          const storage = data !== null && typeof data === 'object' && data.storage !== null && typeof data.storage === 'object' ? data.storage : null
          setCpConfig({ maxCheckpoints: max, retentionDays: days, storage: storage })
          setCpDraft({ maxCheckpoints: String(max), retentionDays: String(days) })
        } catch (caught) {
          setCpNote({ tone: 'error', text: t('settings.checkpoints.loadFailed') + (caught instanceof Error ? caught.message : String(caught)) })
          /* Keep the controls usable with the documented defaults. */
          setCpConfig((prev) => prev !== null ? prev : { maxCheckpoints: 24, retentionDays: 30, storage: null })
          setCpDraft((prev) => prev.maxCheckpoints === '' ? { maxCheckpoints: '24', retentionDays: '30' } : prev)
        } finally {
          setCpLoading(false)
        }
      }
      useEffect(() => {
        void loadCheckpointConfig()
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [])
      const saveCheckpointConfig = async (field, raw) => {
        if (cpBusy === true) return
        const spec = field === 'maxCheckpoints' ? { min: 5, max: 100, fallback: 24 } : { min: 1, max: 365, fallback: 30 }
        const baseConfig = cpConfig === null ? { maxCheckpoints: 24, retentionDays: 30, storage: null } : cpConfig
        const current = typeof baseConfig[field] === 'number' ? baseConfig[field] : spec.fallback
        const parsed = Number.parseInt(String(raw).trim(), 10)
        const value = Number.isFinite(parsed) ? Math.min(spec.max, Math.max(spec.min, parsed)) : current
        setCpDraft((prev) => Object.assign({}, prev, { [field]: String(value) }))
        if (value === baseConfig[field]) return
        setCpBusy(true)
        try {
          const payload = {}
          payload[field] = value
          const data = await request('rollbackConfigSet', payload)
          const next = {
            maxCheckpoints: data !== null && typeof data === 'object' && typeof data.maxCheckpoints === 'number' ? data.maxCheckpoints : (field === 'maxCheckpoints' ? value : baseConfig.maxCheckpoints),
            retentionDays: data !== null && typeof data === 'object' && typeof data.retentionDays === 'number' ? data.retentionDays : (field === 'retentionDays' ? value : baseConfig.retentionDays),
            storage: data !== null && typeof data === 'object' && data.storage !== null && typeof data.storage === 'object' ? data.storage : baseConfig.storage,
          }
          setCpConfig(next)
          setCpDraft({ maxCheckpoints: String(next.maxCheckpoints), retentionDays: String(next.retentionDays) })
          setCpNote({ tone: 'ok', text: t('settings.checkpoints.saved') })
        } catch (caught) {
          setCpNote({ tone: 'error', text: t('settings.checkpoints.saveFailed') + (caught instanceof Error ? caught.message : String(caught)) })
          setCpDraft({ maxCheckpoints: String(baseConfig.maxCheckpoints), retentionDays: String(baseConfig.retentionDays) })
        } finally {
          setCpBusy(false)
        }
      }
      const clearCheckpointSnapshots = async (all) => {
        if (cpBusy === true) return
        setCpBusy(true)
        try {
          const data = await request('rollbackClear', all === true ? { scope: 'all' } : { expiredOnly: true })
          const removed = data !== null && typeof data === 'object' && typeof data.removedCount === 'number' ? data.removedCount : 0
          const baseConfig = cpConfig === null ? { maxCheckpoints: 24, retentionDays: 30, storage: null } : cpConfig
          const storage = data !== null && typeof data === 'object' && data.storage !== null && typeof data.storage === 'object' ? data.storage : baseConfig.storage
          setCpConfig(Object.assign({}, baseConfig, { storage: storage }))
          setCpConfirmAll(false)
          setCpNote({ tone: 'ok', text: fill(t('settings.checkpoints.cleared'), { n: removed }) })
        } catch (caught) {
          setCpNote({ tone: 'error', text: t('checkpoints.clearFailed') + (caught instanceof Error ? caught.message : String(caught)) })
        } finally {
          setCpBusy(false)
        }
      }
      const flush = () => {
        pendingFlush.current = null
        /* The pending TARGET per field, not "whatever the render-time intent
           happens to hold now": the accepted document can already agree with the
           user's new value, which clears the optimistic intent before this flush
           runs — reading it here would then submit the opposite of the click and
           write the switch back to the wrong state. */
        const targets = new Map(dirty.current)
        dirty.current.clear()
        const fields = Array.from(targets.keys())
        if (fields.length === 0) return
        const ops = fields.map((field) => ({ op: 'set', path: [field], value: targets.get(field) === true }))
        const outcome = writeRailFields(ops, scope)
        if (outcome.sent !== true) {
          rollbackFields(fields)
          setNote(t(outcome.reason === 'read-only' ? 'settings.rail.readonly' : 'settings.rail.writeFailed'))
          return
        }
        if (outcome.settled === undefined) return
        void outcome.settled.then((accepted) => {
          if (accepted !== true) {
            rollbackFields(fields)
            setNote(t('settings.rail.writeFailed'))
            return
          }
          for (const field of fields) reconcile(field, targets.get(field) === true, 0)
        })
      }
      const scheduleFlush = () => {
        if (pendingFlush.current !== null) return
        pendingFlush.current = setTimeout(() => { pendingFlush.current = null; flush() }, FLUSH_MS)
        timers.current.add(pendingFlush.current)
      }
      /* dsh 0.2.2-rc.1 renders plugins.bundle.config with { view: 'page' } only;
         the framework does not hand the card a form. The module handle opened in
         apply() is the one document this card, the rail and the order editor read. */
      const scope = railForm
      useEffect(() => {
        const offRail = subscribeRailConfig(bump)
        let offScope
        if (scope !== null && scope !== undefined && typeof scope.subscribe === 'function') {
          const unsubscribe = scope.subscribe(bump)
          if (typeof unsubscribe === 'function') offScope = unsubscribe
        }
        return () => {
          offRail()
          if (offScope !== undefined) offScope()
          for (const timer of Array.from(timers.current)) clearTimeout(timer)
          timers.current.clear()
        }
      }, [])
      void tick
      /* The plugin detail page is the only seat this card has on rc.1, so it is
         always the flat page card: a visual twin of the pc-card / dl-card /
         gb-card pattern in dsh-ptc-cordis-preset, dsh-agent-lang and
         dsh-gitbash-shell. Title + description come from settings.card.*. */
      const cardHead = E('span', { className: 'board-card-head-text' },
        E('span', { className: 'board-card-name' }, t('settings.card.title')),
        E('span', { className: 'board-card-desc' }, t('settings.card.desc')))
      const wrapCard = (body) => embedded === true
        ? E('div', { className: 'board-settings-embedded' }, body)
        : E('div', { className: 'board-card board-card-page' },
            E('div', { className: 'board-card-header board-card-header-flat' }, cardHead), body)
      let snapshot = null
      try { snapshot = scope === null || scope === undefined ? null : scope.getSnapshot() } catch (error) { void error }
      const status = snapshot === null || snapshot === undefined || typeof snapshot.status !== 'string' ? 'absent' : snapshot.status
      const values = snapshot !== null && snapshot !== undefined && snapshot.value !== null && typeof snapshot.value === 'object' ? snapshot.value : null
      // Drop optimistic values the host has since confirmed (post-commit effect).
      useEffect(() => {
        setPending((current) => {
          const keys = Object.keys(current)
          if (keys.length === 0 || values === null) return current
          const next = {}
          let changed = false
          for (const key of keys) {
            if (values[key] === current[key]) {
              changed = true
              /* The accepted document agrees: this intent is no longer pending.
                 Deleting twice is harmless, so a re-invoked updater stays safe. */
              delete intent.current[key]
              continue
            }
            next[key] = current[key]
          }
          return changed ? next : current
        })
      })
      /* The picker catalog loads once per mount (cached module-wide); a rejected
         lookup answers null and the rows simply stay text fields. */
      useEffect(() => {
        let alive = true
        fetchCommitCatalog().then(
          (providers) => { if (alive === true) setPickers((now) => Object.assign({}, now, { catalog: providers })) },
          () => { if (alive === true) setPickers((now) => Object.assign({}, now, { catalog: null })) },
        )
        return () => { alive = false }
      }, [])
      /* The efforts list follows whichever model the settings name — the draft
         counts too, so the picker reacts to a fresh selection before the host
         has echoed the write. Following the session has no fixed model, so
         there is nothing to list (and nothing to ask). */
      const pickerModel = Object.prototype.hasOwnProperty.call(textDraft, 'commitModel') && typeof textDraft.commitModel === 'string'
        ? textDraft.commitModel
        : (values === null ? '' : (values.commitModel === undefined || values.commitModel === null ? '' : String(values.commitModel)))
      useEffect(() => {
        let alive = true
        if (pickerModel === '') {
          setPickers((now) => (now.efforts === null ? now : Object.assign({}, now, { efforts: null })))
          return () => { alive = false }
        }
        fetchCommitEfforts(pickerModel).then(
          (value) => {
            if (alive !== true) return
            const rows = value !== null && typeof value === 'object' && Array.isArray(value.efforts) ? value.efforts : []
            setPickers((now) => Object.assign({}, now, { efforts: rows }))
          },
          () => { if (alive === true) setPickers((now) => Object.assign({}, now, { efforts: null })) },
        )
        return () => { alive = false }
      }, [pickerModel])
      // Loading and unavailable are different states: a bound form that is still
      // answering must not claim the host has no settings service.
      if (status === 'loading' || (status === 'absent' && railForm !== null)) {
        return wrapCard(E('div', { className: 'board-settings board-card-body', 'data-settings-status': 'loading', 'aria-busy': 'true' },
          E('div', { className: 'board-settings-note' }, t('settings.rail.loading'))))
      }
      if (status !== 'ready' || values === null) {
        return wrapCard(E('div', { className: 'board-settings board-card-body', 'data-settings-status': status },
          E('div', { className: 'board-settings-note' }, t('settings.rail.unavailable'))))
      }
      const config = railConfigOfValues(values)
      /* A toggle is a host round trip, so the switch would snap back to the old
         value for a moment and read as "stuck". The optimistic value wins until
         the accepted document agrees with it (then it is dropped). */
      const shown = (spec) => {
        const field = railFieldOf(spec.id)
        if (Object.prototype.hasOwnProperty.call(intent.current, field)) return intent.current[field]
        return config.hidden.indexOf(spec.id) < 0
      }
      /* A host that serves the document but refuses writes gets disabled switches
         and a sentence, not controls that silently do nothing. */
      const readOnly = snapshot.writable !== true
      /* The three placement switches (conversation tab / immersive / composer
         pill) share one target rule: the control's own answer wins; otherwise
         the target is the INVERSE of what is on screen — the synchronous intent
         when the user already touched the field, the accepted document
         otherwise. The parentheses are load-bearing: `cond ? a : b !== false`
         parses as `cond ? a : (b !== false)`, so the old spelling of the
         fallback (`: values[field] !== false) !== true`) made a label click a
         silent no-op — it recomputed the CURRENT value and wrote it back
         unchanged (v0.19.6 user report, fixed in v0.19.7). Keep the inversion
         on the whole expression, never on its last operand. */
      const placementShown = (field) => (Object.prototype.hasOwnProperty.call(intent.current, field)
        ? intent.current[field] === true
        : (field === 'composerInitGit' ? values[field] === true : values[field] !== false))
      const placementTarget = (field, fromControl) => {
        if (fromControl !== null) return fromControl
        const current = placementShown(field)
        return current !== true
      }
      return wrapCard(E('div', { className: 'board-settings board-card-body', 'data-settings-status': status, 'data-settings-readonly': readOnly === true ? 'true' : 'false' },
        E('div', { className: readOnly === true ? 'board-settings-note' : 'board-settings-note board-settings-note-hidden', 'data-settings-readonly-note': '' }, t('settings.rail.readonly')),
        note === '' ? null : E('div', { className: 'board-settings-error', 'data-settings-error': '' }, note),
        /* Three collapsible sections, one per functional domain — the header
           rows are what a collapsed card shows. The readonly/error notes stay
           OUTSIDE them: they are status, not settings, and must stay visible.
           Section 1 carries its own hint (it describes exactly this list). */
        embedded === true ? null : fold('settings.rail.title',
        E('div', { className: 'board-settings-hint' }, t('settings.rail.hint')),
        E('div', { className: 'board-settings-list' }, RAIL_SPECS.map((spec) => {
          const inputId = 'board-rail-' + spec.id
          const visible = shown(spec)
          /* A row, not a <label>: a label that both carries htmlFor and wraps its
             own input toggles twice per click (once for the input, once for the
             label activation), which reads as a stuck switch and writes twice. */
          const toggle = (event) => {
            if (readOnly === true) { setNote(t('settings.rail.readonly')); return }
            const field = railFieldOf(spec.id)
            /* The control's own answer when the browser gives it to us: a click that
               lands while the previous one is still rendering would otherwise
               compose from the pre-click snapshot and be lost (measured: a fast
               double click netted one step instead of returning to its start). The
               row's label span is not a control, so it falls back to the
               synchronous intent — never to the render snapshot alone. */
            const fromControl = event !== undefined && event !== null && event.target !== null
              && event.target !== undefined && typeof event.target.checked === 'boolean'
              ? event.target.checked
              : null
            /* The control already holds the state the user just asked for, so it is
               the TARGET — inverting it here would write the opposite of the click.
               Without a control (the row's label span) the target is the inverse of
               the current intent, falling back to the accepted document. */
            const wanted = fromControl !== null
              ? fromControl
              : (Object.prototype.hasOwnProperty.call(intent.current, field)
                ? intent.current[field] !== true
                : config.hidden.indexOf(spec.id) < 0 !== true)
            intent.current[field] = wanted
            dirty.current.set(field, wanted)
            setPending((now) => Object.assign({}, now, { [field]: wanted }))
            setNote('')
            bump()
            scheduleFlush()
          }
          return E('div', { key: spec.id, className: 'board-settings-row', 'data-rail-action': spec.id },
            E('input', {
              id: inputId,
              type: 'checkbox',
              className: 'board-settings-check',
              'aria-labelledby': inputId + '-label',
              checked: visible,
              disabled: readOnly === true,
              onChange: toggle,
            }),
            E('span', { className: 'board-settings-glyph' }, E(Icon, { name: spec.icon, size: 13 })),
            E('span', { id: inputId + '-label', className: 'board-settings-label', onClick: toggle }, t(spec.key)))
        }))),
        /* Section 2 — placement (issue #8): one switch, the same optimistic-write
           contract the rail rows keep. The conversation tab registers/unregisters
           live (see door 3 in apply), so the flip is visible without a reload. */
        fold('settings.placement.title',
        (() => {
          const field = 'conversationTab'
          const inputId = 'board-placement-' + field
          const shown = placementShown(field)
          const toggle = (event) => {
            if (readOnly === true) { setNote(t('settings.rail.readonly')); return }
            const fromControl = event !== undefined && event !== null && event.target !== null
              && event.target !== undefined && typeof event.target.checked === 'boolean'
              ? event.target.checked
              : null
            const wanted = placementTarget(field, fromControl)
            intent.current[field] = wanted
            dirty.current.set(field, wanted)
            setPending((now) => Object.assign({}, now, { [field]: wanted }))
            setNote('')
            bump()
            scheduleFlush()
          }
          return E('div', { key: field },
            E('div', { className: 'board-settings-row', 'data-placement-row': field },
              E('input', {
                id: inputId,
                type: 'checkbox',
                className: 'board-settings-check',
                'aria-labelledby': inputId + '-label',
                checked: shown,
                disabled: readOnly === true,
                onChange: toggle,
              }),
              E('span', { className: 'board-settings-glyph' }, E(Icon, { name: 'commit', size: 13 })),
              E('span', { id: inputId + '-label', className: 'board-settings-label', onClick: toggle }, t('settings.placement.tab'))),
            E('div', { className: 'board-settings-subnote' }, t('settings.placement.tabHint')))
        })(),
        (() => {
          /* Immersive mode (issue #8 round 3): the conversation seat's
             full-height overlay layout + hidden composer. Default ON — the
             full-height space is what the tab placement is for; flipping it
             re-renders the seat live (the ConversationPanel subscribes to the
             same config). */
          const field = 'immersive'
          const inputId = 'board-placement-' + field
          const shown = placementShown(field)
          const toggle = (event) => {
            if (readOnly === true) { setNote(t('settings.rail.readonly')); return }
            const fromControl = event !== undefined && event !== null && event.target !== null
              && event.target !== undefined && typeof event.target.checked === 'boolean'
              ? event.target.checked
              : null
            const wanted = placementTarget(field, fromControl)
            intent.current[field] = wanted
            dirty.current.set(field, wanted)
            setPending((now) => Object.assign({}, now, { [field]: wanted }))
            setNote('')
            bump()
            scheduleFlush()
          }
          return E('div', { key: field },
            E('div', { className: 'board-settings-row', 'data-placement-row': field },
              E('input', {
                id: inputId,
                type: 'checkbox',
                className: 'board-settings-check',
                'aria-labelledby': inputId + '-label',
                checked: shown,
                disabled: readOnly === true,
                onChange: toggle,
              }),
              E('span', { className: 'board-settings-glyph' }, E(Icon, { name: 'commit', size: 13 })),
              E('span', { id: inputId + '-label', className: 'board-settings-label', onClick: toggle }, t('settings.placement.immersive'))),
            E('div', { className: 'board-settings-subnote' }, t('settings.placement.immersiveHint')))
        })(),
        (() => {
          /* Composer status pill (issue: status in the input bar). Same
             optimistic-write contract as the two rows above; the pill reads
             composerStatus through composerStatusEnabled() and appears or
             disappears live. Default ON. */
          const field = 'composerStatus'
          const inputId = 'board-placement-' + field
          const shown = placementShown(field)
          const toggle = (event) => {
            if (readOnly === true) { setNote(t('settings.rail.readonly')); return }
            const fromControl = event !== undefined && event !== null && event.target !== null
              && event.target !== undefined && typeof event.target.checked === 'boolean'
              ? event.target.checked
              : null
            const wanted = placementTarget(field, fromControl)
            intent.current[field] = wanted
            dirty.current.set(field, wanted)
            setPending((now) => Object.assign({}, now, { [field]: wanted }))
            setNote('')
            bump()
            scheduleFlush()
          }
          return E('div', { key: field },
            E('div', { className: 'board-settings-row', 'data-placement-row': field },
              E('input', {
                id: inputId,
                type: 'checkbox',
                className: 'board-settings-check',
                'aria-labelledby': inputId + '-label',
                checked: shown,
                disabled: readOnly === true,
                onChange: toggle,
              }),
              E('span', { className: 'board-settings-glyph' }, E(Icon, { name: 'branch', size: 13 })),
              E('span', { id: inputId + '-label', className: 'board-settings-label', onClick: toggle }, t('settings.composer.title'))),
            E('div', { className: 'board-settings-subnote' }, t('settings.composer.hint')))
        })(),
        (() => {
          /* Non-Git composer init button: OFF by default so non-Git sessions
             stay clean in the input bar unless opted in. */
          const field = 'composerInitGit'
          const inputId = 'board-placement-' + field
          const shown = placementShown(field)
          const toggle = (event) => {
            if (readOnly === true) { setNote(t('settings.rail.readonly')); return }
            const fromControl = event !== undefined && event !== null && event.target !== null
              && event.target !== undefined && typeof event.target.checked === 'boolean'
              ? event.target.checked
              : null
            const wanted = placementTarget(field, fromControl)
            intent.current[field] = wanted
            dirty.current.set(field, wanted)
            setPending((now) => Object.assign({}, now, { [field]: wanted }))
            setNote('')
            bump()
            scheduleFlush()
          }
          return E('div', { key: field },
            E('div', { className: 'board-settings-row', 'data-placement-row': field },
              E('input', {
                id: inputId,
                type: 'checkbox',
                className: 'board-settings-check',
                'aria-labelledby': inputId + '-label',
                checked: shown,
                disabled: readOnly === true,
                onChange: toggle,
              }),
              E('span', { className: 'board-settings-glyph' }, E(Icon, { name: 'repo', size: 13 })),
              E('span', { id: inputId + '-label', className: 'board-settings-label', onClick: toggle }, t('settings.composer.initGit'))),
            E('div', { className: 'board-settings-subnote' }, t('settings.composer.initGitHint')))
        })(),
        (() => {
          /* Diff placement (issue #28). The old on/off switch could only say
             "panel" or "somewhere external", so "double-click → right sidebar"
             had no way to be expressed. One three-way row now answers WHERE:
             the panel's own pane (which owns split / wrap), the right dock, or
             the bottom workbench. A stored value outside the three reads as the
             default, exactly like diffPlacementOf() decides it at click time —
             one reader, one answer. */
          const field = 'diffPlacement'
          const accepted = diffPlacementOf()
          const shown = Object.prototype.hasOwnProperty.call(textDraft, field)
            && (textDraft[field] === 'inline' || textDraft[field] === 'sidebar' || textDraft[field] === 'dock')
            ? textDraft[field]
            : accepted
          return selectRow(field, 'settings.diff.placement', shown, [
            E('option', { key: 'inline', value: 'inline' }, t('settings.diff.placeInline')),
            E('option', { key: 'sidebar', value: 'sidebar' }, t('settings.diff.placeSidebar')),
            E('option', { key: 'dock', value: 'dock' }, t('settings.diff.placeDock')),
          ], readOnly === true, t('settings.diff.placementHint'))
        })()),
        /* Section 3 — history list display (issue #26): the commit list's date
           column shows relative labels or absolute timestamps. */
        fold('settings.history.title',
        (() => {
          const field = 'dateFormat'
          const accepted = values[field] === 'absolute' ? 'absolute' : 'relative'
          const shown = Object.prototype.hasOwnProperty.call(textDraft, field)
            && (textDraft[field] === 'absolute' || textDraft[field] === 'relative')
            ? textDraft[field]
            : accepted
          return selectRow(field, 'settings.date.label', shown, [
            E('option', { key: 'relative', value: 'relative' }, t('settings.date.relative')),
            E('option', { key: 'absolute', value: 'absolute' }, t('settings.date.absolute')),
          ], readOnly === true, null)
        })()),
        /* Section 4 — the AI commit message (issue #6): model, reasoning and the
           prompt template. */
        fold('settings.commit.title',
        (() => {
          /* The model row is a picker over the host's provider catalog; while
             the catalog has not answered (or cannot), the row stays the plain
             text field it always was. */
          const accepted = values.commitModel === undefined || values.commitModel === null ? '' : String(values.commitModel)
          const shown = Object.prototype.hasOwnProperty.call(textDraft, 'commitModel') && typeof textDraft.commitModel === 'string' ? textDraft.commitModel : accepted
          if (Array.isArray(pickers.catalog)) {
            const listed = pickers.catalog.some((provider) => Array.isArray(provider.models)
              && provider.models.some((model) => provider.id + '/' + model.id === shown))
            return selectRow('commitModel', 'settings.commit.model', shown, [
              E('option', { key: 'follow', value: '' }, t('settings.commit.modelFollow')),
              shown === '' || listed === true ? null : E('option', { key: 'kept', value: shown }, shown),
            ].concat(pickers.catalog.map((provider) => E('optgroup', {
              key: provider.id,
              label: provider.name === provider.id ? provider.id : provider.name + ' (' + provider.id + ')',
            }, (Array.isArray(provider.models) ? provider.models : []).map((model) => E('option', {
              key: model.id, value: provider.id + '/' + model.id,
            }, model.name === model.id ? model.id : model.name + ' — ' + model.id))))), false, null)
          }
          return textRow('commitModel', 'settings.commit.model', 'settings.commit.modelHint', 120, false)
        })(),
        (() => {
          /* The reasoning row follows the model row: following the session has
             no fixed model, so it is the fixed no-reasoning default (the host
             asks for "off" for us); a fixed model lists exactly the efforts
             that route accepts — hand-typing an effort id was issue #7's
             error-prone path. No list (yet/unavailable) keeps the text field. */
          if (pickerModel === '') {
            return selectRow('commitReasoning', 'settings.commit.reasoning', '', [
              E('option', { key: 'default', value: '' }, t('settings.commit.reasoningDefault')),
            ], true, t('settings.commit.reasoningFollowHint'))
          }
          if (pickers.efforts !== null && pickers.efforts.length > 0) {
            const accepted = values.commitReasoning === undefined || values.commitReasoning === null ? '' : String(values.commitReasoning)
            const shown = Object.prototype.hasOwnProperty.call(textDraft, 'commitReasoning') && typeof textDraft.commitReasoning === 'string' ? textDraft.commitReasoning : accepted
            const listed = pickers.efforts.some((row) => row.id === shown)
            return selectRow('commitReasoning', 'settings.commit.reasoning', shown, [
              E('option', { key: 'default', value: '' }, t('settings.commit.reasoningDefault')),
              shown === '' || listed === true ? null : E('option', { key: 'kept', value: shown }, shown),
            ].concat(pickers.efforts.map((row) => E('option', {
              key: row.id, value: row.id,
            }, row.name === row.id ? row.id : row.name + ' (' + row.id + ')'))), false, null)
          }
          return textRow('commitReasoning', 'settings.commit.reasoning', 'settings.commit.reasoningHint', 60, false)
        })(),
        textRow('commitPrompt', 'settings.commit.prompt', 'settings.commit.promptHint', 2000, true)),
        /* Section 5 — conversation checkpoint management (storage, retention,
           bulk cleanup). Reads rollbackConfigGet on mount. */
        (() => {
          const cfg = cpConfig
          const storage = cfg === null ? null : cfg.storage
          const storagePath = storage !== null && typeof storage.root === 'string' ? storage.root : ''
          const totalCount = storage !== null && typeof storage.totalCount === 'number' ? storage.totalCount : 0
          const totalBytes = storage !== null && typeof storage.totalBytes === 'number' ? storage.totalBytes : 0
          const engineKnown = storage !== null && typeof storage.engine === 'string' && storage.engine !== ''
          const engineLabel = engineKnown === true
            ? t(storage.engine.toLowerCase().indexOf('git') >= 0 ? 'settings.checkpoints.engineShadowGit' : 'settings.checkpoints.engineFiles')
            : '—'
          return fold('settings.checkpoints.title',
            E('div', { className: 'board-cp-settings', 'data-cp-settings': '' },
              cpLoading === true && cfg === null ? E('div', { className: 'board-settings-note' }, t('settings.checkpoints.loading')) : null,
              E('div', { className: 'board-cp-setting-line' },
                E('span', { className: 'board-cp-setting-key' }, t('settings.checkpoints.storage')),
                E('span', { className: 'board-cp-setting-path', title: storagePath }, storagePath === '' ? '—' : storagePath),
                E('button', {
                  type: 'button', className: 'board-btn board-btn-small',
                  disabled: storagePath === '',
                  onClick: () => { copyText(storagePath); setCpNote({ tone: 'ok', text: t('settings.checkpoints.pathCopied') }) },
                }, t('settings.checkpoints.copyPath'))),
              E('div', { className: 'board-cp-setting-line' },
                E('span', { className: 'board-cp-setting-key' }, t('settings.checkpoints.stats')),
                E('span', { className: 'board-cp-setting-value' }, fill(t('settings.checkpoints.countN'), { n: totalCount }) + ' · ' + formatCheckpointBytes(totalBytes))),
              E('div', { className: 'board-cp-setting-line' },
                E('span', { className: 'board-cp-setting-key' }, t('settings.checkpoints.engine')),
                E('span', { className: 'board-cp-setting-value' }, engineLabel)),
              E('div', { className: 'board-cp-setting-fields' },
                E('label', { className: 'board-cp-field' },
                  E('span', { className: 'board-cp-field-label' }, t('settings.checkpoints.maxLabel')),
                  E('input', {
                    type: 'number', className: 'board-input board-settings-input', min: 5, max: 100, step: 1,
                    value: cpDraft.maxCheckpoints, disabled: cpBusy === true,
                    'aria-label': t('settings.checkpoints.maxLabel'),
                    onChange: (event) => setCpDraft((prev) => Object.assign({}, prev, { maxCheckpoints: event.target.value })),
                    onBlur: () => { void saveCheckpointConfig('maxCheckpoints', cpDraft.maxCheckpoints) },
                    onKeyDown: (event) => { if (event.key === 'Enter') event.currentTarget.blur() },
                  }),
                  E('span', { className: 'board-settings-subnote' }, t('settings.checkpoints.maxHint'))),
                E('label', { className: 'board-cp-field' },
                  E('span', { className: 'board-cp-field-label' }, t('settings.checkpoints.retentionLabel')),
                  E('input', {
                    type: 'number', className: 'board-input board-settings-input', min: 1, max: 365, step: 1,
                    value: cpDraft.retentionDays, disabled: cpBusy === true,
                    'aria-label': t('settings.checkpoints.retentionLabel'),
                    onChange: (event) => setCpDraft((prev) => Object.assign({}, prev, { retentionDays: event.target.value })),
                    onBlur: () => { void saveCheckpointConfig('retentionDays', cpDraft.retentionDays) },
                    onKeyDown: (event) => { if (event.key === 'Enter') event.currentTarget.blur() },
                  }),
                  E('span', { className: 'board-settings-subnote' }, t('settings.checkpoints.retentionHint')))),
              E('div', { className: 'board-cp-setting-actions' },
                E('button', {
                  type: 'button', className: 'board-btn board-btn-small',
                  disabled: cpBusy === true,
                  onClick: () => { void clearCheckpointSnapshots(false) },
                }, t('settings.checkpoints.cleanupExpired')),
                E('button', {
                  type: 'button', className: 'board-btn board-btn-small board-btn-danger',
                  disabled: cpBusy === true,
                  onClick: () => setCpConfirmAll(true),
                }, t('settings.checkpoints.clearAll'))),
              cpConfirmAll === true ? E('div', { className: 'board-cp-setting-confirm', role: 'alert' },
                E('span', { className: 'board-cp-confirm-text' }, t('settings.checkpoints.clearAllConfirm')),
                E('button', {
                  type: 'button', className: 'board-btn board-btn-small board-btn-danger',
                  disabled: cpBusy === true,
                  onClick: () => { void clearCheckpointSnapshots(true) },
                }, t('settings.checkpoints.confirm')),
                E('button', {
                  type: 'button', className: 'board-btn board-btn-small',
                  disabled: cpBusy === true,
                  onClick: () => setCpConfirmAll(false),
                }, t('confirm.cancel'))) : null,
              cpNote === null ? null : E('div', {
                className: 'board-cp-setting-note' + (cpNote.tone === 'ok' ? ' board-cp-setting-note-ok' : cpNote.tone === 'error' ? ' board-cp-setting-note-error' : ''),
              }, cpNote.text)))
        })()))
    }

    function RailSettings(props) {
      const t = props.t
      const [dragId, setDragId] = useState(null)
      const [tab, setTab] = useState('general')
      return E('div', {
        className: 'board-overlay',
        onMouseDown: (event) => { if (event.target === event.currentTarget) props.onClose() },
      },
        E('div', { className: 'board-dialog board-dialog-wide board-settings-dialog' },
          E('div', { className: 'board-settings-dialog-head' },
            E('div', { className: 'board-dialog-title' }, t('settings.card.title')),
            E('div', { className: 'board-settings-tabs', role: 'tablist' },
              E('button', {
                type: 'button', role: 'tab', 'aria-selected': tab === 'general' ? 'true' : 'false',
                className: 'board-settings-tab' + (tab === 'general' ? ' board-settings-tab-active' : ''),
                onClick: () => setTab('general'),
              }, t('settings.tab.general')),
              E('button', {
                type: 'button', role: 'tab', 'aria-selected': tab === 'rail' ? 'true' : 'false',
                className: 'board-settings-tab' + (tab === 'rail' ? ' board-settings-tab-active' : ''),
                onClick: () => setTab('rail'),
              }, t('settings.tab.rail')))),
          E('div', { className: 'board-settings-dialog-body' },
            tab === 'general'
              ? E(RailSettingsCard, { t: t, embedded: true })
              : E(Fragment, null,
                  E('div', { className: 'board-dialog-text' }, t('rail.settingsHint')),
                  E('div', { className: 'board-rail-list' },
                    props.items.map((item, index) => E('div', {
                      key: item.id,
                      className: 'board-rail-item'
                        + (item.hidden === true ? ' board-rail-item-off' : '')
                        + (dragId === item.id ? ' board-rail-item-drag' : ''),
                      draggable: true,
                      onDragStart: (event) => {
                        setDragId(item.id)
                        if (event.dataTransfer !== undefined && event.dataTransfer !== null) {
                          event.dataTransfer.effectAllowed = 'move'
                          try { event.dataTransfer.setData('text/plain', item.id) } catch (error) { void error }
                        }
                      },
                      onDragEnd: () => setDragId(null),
                      onDragOver: (event) => { event.preventDefault() },
                      onDrop: (event) => { event.preventDefault(); props.onDrop(dragId, item.id); setDragId(null) },
                    },
                      E('span', { className: 'board-rail-grip' }, E(Icon, { name: 'grip', size: 12 })),
                      E('span', { className: 'board-rail-item-icon board-tone-' + item.tone }, E(Icon, { name: item.icon, size: 13 })),
                      E('span', { className: 'board-rail-item-label' }, item.label),
                      E('button', {
                        type: 'button', className: 'board-icon-btn board-icon-btn-small', title: t('rail.up'),
                        disabled: index === 0, onClick: () => props.onMove(item.id, -1),
                      }, E(Icon, { name: 'up', size: 12 })),
                      E('button', {
                        type: 'button', className: 'board-icon-btn board-icon-btn-small', title: t('rail.down'),
                        disabled: index === props.items.length - 1, onClick: () => props.onMove(item.id, 1),
                      }, E(Icon, { name: 'down', size: 12 })),
                      E('button', {
                        type: 'button',
                        className: 'board-icon-btn board-icon-btn-small' + (item.hidden === true ? '' : ' board-icon-btn-active'),
                        title: item.hidden === true ? t('rail.show') : t('rail.hide'),
                        onClick: () => props.onToggle(item.id),
                      }, E(Icon, { name: item.hidden === true ? 'eyeOff' : 'eye', size: 13 }))))))),
          E('div', { className: 'board-dialog-actions' },
            tab === 'rail' ? E('button', { type: 'button', className: 'board-btn', onClick: props.onReset }, t('rail.reset')) : null,
            E('button', { type: 'button', className: 'board-btn board-btn-primary', onClick: props.onClose }, t('confirm.ok')))))
    }

    /* Transient result chips, anchored inside the panel (see ContextMenu for why
       nothing here is position:fixed). A toast can carry one action — currently
       'undo', which is how a real delete is still reversible. */
    function ToastStack(props) {
      if (props.toasts.length === 0) return null
      return E('div', { className: 'board-toasts' }, props.toasts.map((item) => E('div', {
        key: item.id,
        className: 'board-toast' + (item.tone === undefined ? '' : ' board-toast-' + item.tone),
      },
        E('span', { className: 'board-toast-icon' }, E(Icon, { name: item.icon === undefined ? 'check' : item.icon, size: 13 })),
        E('span', { className: 'board-toast-text', title: item.text }, item.text),
        item.actionLabel === undefined ? null : E('button', {
          type: 'button', className: 'board-toast-action', onClick: () => item.onAction(),
        }, item.actionLabel),
        E('button', {
          type: 'button', className: 'board-icon-btn board-icon-btn-small',
          title: props.t('toast.close'), onClick: () => item.onClose(),
        }, E(Icon, { name: 'close', size: 11 })))))
    }

    function PromptDialog(props) {
      const [value, setValue] = useState(props.initialValue === undefined ? '' : props.initialValue)
      const ref = useRef(null)
      useEffect(() => { if (ref.current !== null) ref.current.focus() }, [])
      const submit = () => { if (value.trim() !== '') props.onSubmit(value.trim()) }
      const options = Array.isArray(props.options) && props.options.length > 0 ? props.options : null
      const listId = options !== null ? 'board-prompt-list-' + String(props.title || 'opt').replace(/\W+/g, '') : undefined
      return E('div', { className: 'board-overlay' },
        E('div', { className: 'board-dialog' },
          E('div', { className: 'board-dialog-title' }, props.title),
          E('input', {
            ref: ref, className: 'board-input', value: value, spellCheck: false,
            list: listId,
            placeholder: props.placeholder === undefined ? '' : props.placeholder,
            onChange: (event) => setValue(event.target.value),
            onKeyDown: (event) => {
              if (event.key === 'Enter') { event.preventDefault(); submit() }
              if (event.key === 'Escape') { event.preventDefault(); props.onCancel() }
            },
          }),
          options === null ? null : E('datalist', { id: listId }, options.map((opt) => E('option', { key: opt, value: opt }))),
          E('div', { className: 'board-dialog-actions' },
            E('button', { type: 'button', className: 'board-btn', onClick: props.onCancel }, props.cancelLabel),
            E('button', { type: 'button', className: 'board-btn board-btn-primary', onClick: submit }, props.okLabel))))
    }

    /* VS Code's "Clone...": a URL plus an absolute target path. Two inputs in
       one dialog — chaining two single prompts would forget the URL by the
       time the directory is typed. */
    function CloneDialog(props) {
      const [url, setUrl] = useState('')
      const [dir, setDir] = useState('')
      const ref = useRef(null)
      useEffect(() => { if (ref.current !== null) ref.current.focus() }, [])
      const ready = url.trim() !== '' && dir.trim() !== ''
      const submit = () => { if (ready === true) props.onSubmit(url.trim(), dir.trim()) }
      const onKey = (event) => {
        if (event.key === 'Enter') { event.preventDefault(); submit() }
        if (event.key === 'Escape') { event.preventDefault(); props.onCancel() }
      }
      return E('div', { className: 'board-overlay' },
        E('div', { className: 'board-dialog' },
          E('div', { className: 'board-dialog-title' }, props.title),
          E('input', {
            ref: ref, className: 'board-input', value: url, spellCheck: false,
            placeholder: props.urlPlaceholder === undefined ? '' : props.urlPlaceholder,
            onChange: (event) => setUrl(event.target.value), onKeyDown: onKey,
          }),
          E('input', {
            className: 'board-input', value: dir, spellCheck: false,
            placeholder: props.dirPlaceholder === undefined ? '' : props.dirPlaceholder,
            onChange: (event) => setDir(event.target.value), onKeyDown: onKey,
          }),
          E('div', { className: 'board-dialog-actions' },
            E('button', { type: 'button', className: 'board-btn', onClick: props.onCancel }, props.cancelLabel),
            E('button', { type: 'button', className: 'board-btn board-btn-primary', disabled: ready === false, onClick: submit }, props.okLabel))))
    }

    /* A worktree create dialog: unlike CloneDialog it has a mode (a NEW branch
       versus an existing one), so the branch field means two different things
       and the base field only exists in the first mode. Validation is local
       (non-empty fields) plus whatever the host rejects; onSubmit resolves to
       null on success or the message to show under the fields. */
    function WorktreeDialog(props) {
      const t = props.t
      const [mode, setMode] = useState('new')
      const [path, setPath] = useState('')
      const [branch, setBranch] = useState('')
      const [base, setBase] = useState('')
      const [error, setError] = useState(null)
      const [sending, setSending] = useState(false)
      const pathRef = useRef(null)
      const alive = useRef(true)
      useEffect(() => { if (pathRef.current !== null) pathRef.current.focus() }, [])
      useEffect(() => () => { alive.current = false }, [])
      const ready = path.trim() !== '' && branch.trim() !== '' && sending === false
      const submit = async () => {
        if (ready !== true) return
        const draft = { path: path.trim(), branch: branch.trim(), createBranch: mode === 'new' }
        if (mode === 'new' && base.trim() !== '') draft.base = base.trim()
        setError(null)
        setSending(true)
        try {
          const message = await props.onSubmit(draft)
          if (alive.current === true && typeof message === 'string' && message !== '') setError(message)
        } finally {
          if (alive.current === true) setSending(false)
        }
      }
      const onKey = (event) => {
        if (event.key === 'Enter') { event.preventDefault(); void submit() }
        if (event.key === 'Escape') { event.preventDefault(); props.onCancel() }
      }
      return E('div', { className: 'board-overlay' },
        E('div', { className: 'board-dialog board-wt-dialog' },
          E('div', { className: 'board-dialog-title' }, props.title),
          E('label', { className: 'board-wt-field' },
            E('span', { className: 'board-wt-label' }, t('worktrees.path')),
            E('input', {
              ref: pathRef, className: 'board-input', value: path, spellCheck: false,
              placeholder: '/abs/path/to/worktree',
              onChange: (event) => setPath(event.target.value), onKeyDown: onKey,
            })),
          E('div', { className: 'board-wt-field' },
            E('span', { className: 'board-wt-label' }, t('worktrees.branch')),
            E(Segmented, {
              value: mode,
              onChange: setMode,
              items: [
                { id: 'new', label: t('worktrees.newBranch') },
                { id: 'existing', label: t('worktrees.existingBranch') },
              ],
            }),
            E('input', {
              className: 'board-input', value: branch, spellCheck: false,
              placeholder: 'feature/name',
              onChange: (event) => setBranch(event.target.value), onKeyDown: onKey,
            })),
          mode === 'new' ? E('label', { className: 'board-wt-field' },
            E('span', { className: 'board-wt-label' }, t('worktrees.base')),
            E('input', {
              className: 'board-input', value: base, spellCheck: false,
              placeholder: 'HEAD',
              onChange: (event) => setBase(event.target.value), onKeyDown: onKey,
            })) : null,
          error === null ? null : E('div', { className: 'board-wt-error' }, error),
          E('div', { className: 'board-dialog-actions' },
            E('button', { type: 'button', className: 'board-btn', onClick: props.onCancel }, props.cancelLabel),
            E('button', { type: 'button', className: 'board-btn board-btn-primary', disabled: ready !== true, onClick: () => { void submit() } }, t('worktrees.create')))))
    }

    /* VS Code's "Git output" view (showOutput): the tail of the host's git-run
       ring buffer, fetched through the gitLogs method. A debugging view —
       opened on demand, refreshed by hand; newest land at the bottom and the
       body auto-scrolls to them. Panel-internal absolute positioning (13). */
    function GitOutputDrawer(props) {
      const t = props.t
      const ref = useRef(null)
      useEffect(() => { if (ref.current !== null) ref.current.scrollTop = ref.current.scrollHeight }, [props.entries])
      return E('div', { className: 'board-gitlog' },
        E('div', { className: 'board-gitlog-head' },
          E('span', { className: 'board-gitlog-title' }, t('gitLog.title')),
          E('span', { className: 'board-topbar-spacer' }),
          E('button', { type: 'button', className: 'board-icon-btn board-icon-btn-small', title: t('toolbar.refresh'), onClick: props.onRefresh }, E(Icon, { name: 'refresh', size: 13 })),
          E('button', { type: 'button', className: 'board-icon-btn board-icon-btn-small', title: t('confirm.cancel'), onClick: props.onClose }, E(Icon, { name: 'collapse', size: 13 }))),
        props.entries.length === 0
          ? E('div', { className: 'board-gitlog-empty' }, t('gitLog.empty'))
          : E('div', { className: 'board-gitlog-body', ref: ref },
            props.entries.map((entry, index) => E('div', {
              key: index,
              className: 'board-gitlog-row' + (String(entry.code) === '0' ? '' : ' board-gitlog-row-bad'),
            },
              E('div', { className: 'board-gitlog-meta' },
                E('span', { className: 'board-gitlog-code' }, String(entry.code)),
                E('span', { className: 'board-gitlog-ms' }, String(entry.ms) + 'ms'),
                E('span', { className: 'board-gitlog-at' }, String(entry.at)),
                E('span', { className: 'board-gitlog-argv' }, String(entry.argv))),
              entry.out === '' && entry.err === '' ? null
                : E('pre', { className: 'board-gitlog-pre' }, String(entry.err) === '' ? String(entry.out) : String(entry.out) + '\n' + String(entry.err))))))
    }

    /* A destructive confirm: focus starts on Cancel (never on the red button), Enter
       only submits when the dialog asked for a typed confirmation, and passing
       requireText turns the dialog into a type-the-name gate. */
    function ConfirmDialog(props) {
      const t = props.t
      const [typed, setTyped] = useState('')
      const cancelRef = useRef(null)
      const needText = typeof props.requireText === 'string' && props.requireText !== ''
      const matches = needText === false || typed.trim() === props.requireText
      useEffect(() => { if (cancelRef.current !== null) cancelRef.current.focus() }, [])
      return E('div', { className: 'board-overlay' },
        E('div', { className: 'board-dialog' },
          E('div', { className: 'board-dialog-title' }, props.title),
          E('div', { className: 'board-dialog-text' }, props.text),
          needText === false ? null : E('input', {
            className: 'board-input', value: typed, spellCheck: false,
            placeholder: fill(t('confirm.typeName'), { name: props.requireText }),
            onChange: (event) => setTyped(event.target.value),
            onKeyDown: (event) => { if (event.key === 'Enter' && matches === true) props.onConfirm() },
          }),
          E('div', { className: 'board-dialog-actions' },
            E('button', { ref: cancelRef, type: 'button', className: 'board-btn', onClick: props.onCancel }, props.cancelLabel),
            E('button', { type: 'button', className: 'board-btn board-btn-danger', disabled: matches === false, onClick: props.onConfirm }, props.okLabel))))
    }

    function Segmented(props) {
      return E('div', { className: 'board-seg' },
        props.items.map((item) => E('button', {
          key: item.id,
          type: 'button',
          className: 'board-seg-item',
          'data-active': props.value === item.id ? 'true' : 'false',
          onClick: () => props.onChange(item.id),
        }, item.label)))
    }

    /* Issue #25: merge is not one verb any more. The four modes map to the
       flags the host already accepts (or now accepts: --no-commit); the hint
       under the selector spells out what the chosen flag does, because --no-ff
       and --squash are exactly the words users ask for but may not remember
       the consequences of. */
    function MergeDialog(props) {
      const t = props.t
      /* The row menu knows both ends, but a detached HEAD (or a stale branches
         snapshot) leaves `current` empty: keep the generic button instead of
         naming a branch that may not exist. The title stays short; the button
         carries the two branch names. */
      const current = props.current === undefined || props.current === null ? '' : props.current
      const [mode, setMode] = useState('default')
      return E('div', { className: 'board-overlay' },
        E('div', { className: 'board-dialog board-merge-dialog' },
          E('div', { className: 'board-dialog-title' }, fill(t('merge.title'), { branch: props.branch })),
          E('div', { className: 'board-dialog-text' }, fill(t('merge.into'), { branch: props.branch })),
          E(Segmented, {
            value: mode,
            onChange: setMode,
            items: [
              { id: 'default', label: t('merge.modeDefault') },
              { id: 'noFf', label: t('merge.modeNoFf') },
              { id: 'squash', label: t('merge.modeSquash') },
              { id: 'noCommit', label: t('merge.modeNoCommit') },
            ],
          }),
          E('div', { className: 'board-dialog-text board-merge-hint' }, fill(t('merge.hint.' + mode), { branch: props.branch })),
          E('div', { className: 'board-dialog-actions' },
            E('button', { type: 'button', className: 'board-btn', onClick: props.onCancel }, t('confirm.cancel')),
            E('button', { type: 'button', className: 'board-btn board-btn-primary', onClick: () => props.onSubmit(mode) }, current === '' ? t('action.mergeIntoCurrent') : fill(t('action.mergeBranchInto'), { branch: props.branch, current: current })))))
    }

    /* Pull is a strategy decision, not one button with an implicit default.
       The host already maps these three ids to --no-rebase / --rebase /
       --ff-only; expose all three in the foreground flow. */
    function PullDialog(props) {
      const t = props.t
      const [mode, setMode] = useState('merge')
      return E('div', { className: 'board-overlay' },
        E('div', { className: 'board-dialog board-merge-dialog dsp-pull-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('cx.pull.title') },
          E('div', { className: 'board-dialog-title' }, t('cx.pull.title')),
          E('div', { className: 'board-dialog-text' }, fill(t('cx.pull.target'), { target: props.target })),
          E(Segmented, {
            value: mode,
            onChange: setMode,
            items: [
              { id: 'merge', label: t('cx.pull.mode.merge') },
              { id: 'rebase', label: t('cx.pull.mode.rebase') },
              { id: 'ff-only', label: t('cx.pull.mode.ff-only') },
            ],
          }),
          E('div', { className: 'board-dialog-text board-merge-hint' }, t('cx.pull.hint.' + mode)),
          E('div', { className: 'board-dialog-actions' },
            E('button', { type: 'button', className: 'board-btn', onClick: props.onCancel }, t('confirm.cancel')),
            E('button', { type: 'button', className: 'board-btn board-btn-primary', 'data-pull-run': mode, onClick: () => props.onSubmit(mode) }, t('cx.pull.run')))))
    }

    /* A draggable divider between two panes. The pane it resizes is the sibling
       it is rendered against, and its size is MEASURED at pointerdown — so a pane
       still living on its stylesheet default (a percentage cap, or a diff pane
       sized by its own content) drags from exactly where it looks. Pointer capture
       keeps the drag alive once the pointer leaves the 8px hit area, and
       touch-action:none is what stops a phone from scrolling the panel instead of
       resizing it. Arrow keys nudge (Shift = 4x), double-click resets, and the
       whole thing is focusable so the divider is reachable without a mouse. */
    function Gutter(props) {
      const dragRef = useRef(null)
      const targetOf = (node) => (props.side === 'next' ? node.nextElementSibling : node.previousElementSibling)
      const extentOf = (node) => {
        if (node === null || typeof node.getBoundingClientRect !== 'function') return 0
        const rect = node.getBoundingClientRect()
        return props.vertical === true ? rect.width : rect.height
      }
      const sign = props.side === 'next' ? -1 : 1
      /* Pointermove arrives faster than frames can paint, and every dragPane
       * does a forced reflow (measurePanes) plus two setStates — handling each
       * event is layout thrashing, and the report (#16 follow-up) is exactly
       * that: a drag starts smooth, then feels glued to the cursor. The latest
       * px parks in a ref and ONE rAF per frame hands it to the clamp; pointerup
       * flushes the parked value first so a gesture never ends on a stale size. */
      const frameRef = useRef(0)
      const pendingRef = useRef(null)
      const flushRef = useRef(null)
      useEffect(() => () => { if (frameRef.current !== 0) cancelAnimationFrame(frameRef.current) }, [])
      flushRef.current = () => {
        if (frameRef.current !== 0) { cancelAnimationFrame(frameRef.current); frameRef.current = 0 }
        const value = pendingRef.current
        pendingRef.current = null
        if (value !== null) props.onDrag(value)
      }
      const onPointerDown = (event) => {
        if (event.button !== undefined && event.button !== 0) return
        dragRef.current = {
          id: event.pointerId,
          at: props.vertical === true ? event.clientX : event.clientY,
          size: extentOf(targetOf(event.currentTarget)),
        }
        if (typeof event.currentTarget.setPointerCapture === 'function') event.currentTarget.setPointerCapture(event.pointerId)
        if (typeof event.currentTarget.focus === 'function') event.currentTarget.focus()
        props.onStart()
      }
      const onPointerMove = (event) => {
        const drag = dragRef.current
        if (drag === null || drag.id !== event.pointerId) return
        const at = props.vertical === true ? event.clientX : event.clientY
        pendingRef.current = drag.size + sign * (at - drag.at)
        if (frameRef.current === 0) frameRef.current = requestAnimationFrame(() => flushRef.current())
      }
      const onPointerUp = () => {
        if (dragRef.current === null) return
        dragRef.current = null
        if (frameRef.current !== 0) flushRef.current()
        props.onEnd()
      }
      const onKeyDown = (event) => {
        const step = event.shiftKey === true ? 32 : 8
        const axis = props.vertical === true
          ? (event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0)
          : (event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0)
        if (axis === 0) return
        event.preventDefault()
        props.onDrag(extentOf(targetOf(event.currentTarget)) + sign * axis * step)
        props.onEnd()
      }
      const label = fill(props.t('pane.resize'), { name: props.t(props.nameKey) })
      return E('div', {
        className: 'board-gutter ' + (props.vertical === true ? 'board-gutter-v' : 'board-gutter-h')
          + (props.active === true ? ' board-gutter-active' : ''),
        role: 'separator',
        tabIndex: 0,
        'aria-orientation': props.vertical === true ? 'vertical' : 'horizontal',
        'aria-label': label,
        'aria-valuenow': props.value,
        'aria-valuemin': props.min,
        'aria-valuemax': props.max,
        title: label,
        onPointerDown: onPointerDown,
        onPointerMove: onPointerMove,
        onPointerUp: onPointerUp,
        onPointerCancel: onPointerUp,
        onLostPointerCapture: onPointerUp,
        onDoubleClick: () => props.onReset(),
        onKeyDown: onKeyDown,
      })
    }

    /* “This is taking too long” (load diagnostics): a normal load finishes in
       well under two seconds, so nothing is rendered until the current trace
       crosses LOAD_TRACE_SLOW_MS. From then on the strip names the phase that
       is still running and asks the host which git children are alive:
       - a command here means git itself is slow (large status, network fetch,
         a Windows git.exe spawn storm);
       - an empty registry means the wait is in the plugin/host JS, not in git;
       - no answer at all means the host event loop is blocked.
       The phase segments are the progress bar: green done, pulsing active,
       faint waiting/skipped, red failed. */
    const LOAD_PHASE_KEYS = {
      fetch: 'load.fetch',
      summary: 'load.summary',
      stats: 'load.stats',
      branches: 'load.branches',
      log: 'load.log',
      repos: 'load.repos',
    }

    function LoadTrace(props) {
      const t = props.t
      const trace = props.trace
      const [now, setNow] = useState(() => Date.now())
      const [diag, setDiag] = useState(null)
      const [copied, setCopied] = useState(false)
      const copyTimer = useRef(0)
      const done = trace === null || trace.done === true

      useEffect(() => {
        if (done) return undefined
        setNow(Date.now())
        const timer = setInterval(() => {
          if (typeof document !== 'undefined' && document.hidden === true) return
          setNow(Date.now())
        }, LOAD_TRACE_CLOCK_MS)
        return () => clearInterval(timer)
      }, [trace, done])

      useEffect(() => {
        setDiag(null)
        setCopied(false)
      }, [trace])

      useEffect(() => () => {
        if (copyTimer.current !== 0) clearTimeout(copyTimer.current)
      }, [])

      const elapsed = trace === null ? 0 : Math.max(0, now - trace.startedAt)
      const slow = trace !== null && trace.done !== true && elapsed >= LOAD_TRACE_SLOW_MS

      useEffect(() => {
        if (slow !== true) return undefined
        let cancelled = false
        let inFlight = false
        const poll = async () => {
          if (typeof document !== 'undefined' && document.hidden === true) return
          if (inFlight) return
          inFlight = true
          let settled = false
          /* A blocked host event loop cannot answer this route either: the
             request simply never settles, so the wait itself is the signal.
             The timer is a diagnosis, not a cancellation — a late answer still
             replaces it. */
          const timer = setTimeout(() => {
            if (!cancelled && !settled) setDiag({ data: null, at: Date.now(), error: 'diagnostics timed out' })
          }, LOAD_TRACE_TIMEOUT_MS)
          try {
            const data = await request('diagnostics', {})
            settled = true
            if (timer !== 0) clearTimeout(timer)
            if (!cancelled) setDiag({ data: data, at: Date.now(), error: null })
          } catch (caught) {
            settled = true
            if (timer !== 0) clearTimeout(timer)
            if (!cancelled) setDiag({ data: null, at: Date.now(), error: caught instanceof Error ? caught.message : String(caught) })
          } finally {
            inFlight = false
          }
        }
        void poll()
        const timer = setInterval(() => {
          if (typeof document !== 'undefined' && document.hidden === true) return
          void poll()
        }, LOAD_TRACE_POLL_MS)
        return () => { cancelled = true; clearInterval(timer) }
      }, [slow, props.request])

      if (done || slow !== true) return null

      const order = trace.kind === 'repos'
        ? ['repos']
        : trace.withFetch === true
          ? ['fetch', 'summary', 'stats', 'branches', 'log']
          : ['summary', 'stats', 'branches', 'log']
      const stateOf = (name) => {
        const phase = trace.phases[name]
        return phase === undefined ? 'waiting' : phase.state
      }
      const completed = order.filter((name) => {
        const state = stateOf(name)
        return state === 'done' || state === 'skipped' || state === 'error'
      }).length
      const percent = order.length === 0 ? 0 : Math.round((completed / order.length) * 100)
      const activePhases = order.filter((name) => stateOf(name) === 'active').map((name) => t(LOAD_PHASE_KEYS[name]))
      const activeCalls = diag !== null && diag.data !== null && Array.isArray(diag.data.active) ? diag.data.active : []
      const slowest = activeCalls.length === 0 ? null : activeCalls[0]
      const hostText = t('load.host')
      let gitText
      if (diag !== null && diag.error !== null) gitText = t('load.unresponsive')
      else if (slowest !== null) gitText = fill(t('load.git'), { command: slowest.command, n: (slowest.elapsedMs / 1000).toFixed(1) })
      else gitText = hostText
      const phaseText = activePhases.length === 0 ? hostText : activePhases.join(' · ')
      const detail = phaseText === hostText ? gitText : phaseText + ' · ' + gitText

      const copy = () => {
        const phases = {}
        for (const name of order) phases[name] = stateOf(name)
        const report = {
          at: new Date().toISOString(),
          kind: trace.kind,
          elapsedMs: elapsed,
          phases: phases,
          active: activeCalls,
          diagnostics: diag === null ? null : { at: new Date(diag.at).toISOString(), error: diag.error },
          cwd: props.cwd === undefined ? null : props.cwd,
          repoRoot: props.repoRoot === null ? null : props.repoRoot,
        }
        copyText(JSON.stringify(report, null, 2))
        setCopied(true)
        if (copyTimer.current !== 0) clearTimeout(copyTimer.current)
        copyTimer.current = setTimeout(() => setCopied(false), 1500)
      }

      return E('div', { className: 'board-loadtrace', role: 'status' },
        E('div', { className: 'board-loadtrace-head' },
          E('span', { className: 'board-loadtrace-title' }, t('load.slow')),
          E('span', { className: 'board-loadtrace-elapsed' }, fill(t('load.elapsed'), { n: (elapsed / 1000).toFixed(1) })),
          E('span', { className: 'board-topbar-spacer' }),
          E('button', {
            type: 'button',
            className: 'board-btn board-btn-small board-loadtrace-copy',
            onClick: copy,
          }, copied ? t('load.copied') : t('load.copy'))),
        E('div', {
          className: 'board-loadbar',
          role: 'progressbar',
          'aria-valuemin': 0,
          'aria-valuemax': 100,
          'aria-valuenow': percent,
          title: detail,
        }, order.map((name) => E('span', {
          key: name,
          className: 'board-loadseg',
          'data-phase': name,
          'data-state': stateOf(name),
          title: t(LOAD_PHASE_KEYS[name]),
        }))),
        E('div', { className: 'board-loadtrace-detail', title: detail }, detail))
    }

    /* “Open another repository…” (issue #29): the host only scans the
       workspace tree, so a checkout elsewhere needs one typed absolute path.
       The host resolves the path to its top level and the caller merges the
       resulting row into the picker. Local busy/error state keeps a bad path
       next to the field instead of closing the menu over a banner. */
    function ManualRepoEntry(props) {
      const t = props.t
      const [open, setOpen] = useState(false)
      const [value, setValue] = useState('')
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const inputRef = useRef(null)
      useEffect(() => {
        const input = inputRef.current
        if (open === true && input !== null && typeof input.focus === 'function') input.focus({ preventScroll: true })
      }, [open])
      if (typeof props.onOpen !== 'function') return null
      const submit = async () => {
        const typed = value.trim()
        if (typed === '' || busy === true) return
        setBusy(true)
        setError('')
        try {
          await props.onOpen(typed)
          setValue('')
          setOpen(false)
        } catch (caught) {
          setError(caught instanceof Error ? caught.message : String(caught))
        } finally { setBusy(false) }
      }
      const onKeyDown = (event) => {
        if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); void submit(); return }
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          if (open === true) { setOpen(false); setError(''); return }
          if (typeof props.onClose === 'function') props.onClose()
        }
      }
      if (open !== true) {
        return E('div', { className: 'board-pick-manual' },
          E('button', {
            type: 'button', className: 'board-pick-manual-open',
            onClick: () => { setOpen(true); setError('') },
          }, E(Icon, { name: 'folder', size: 12 }), E('span', null, t('repo.manualOpen'))))
      }
      return E('div', { className: 'board-pick-manual' },
        E('div', { className: 'board-pick-manual-form' },
          E('input', {
            ref: inputRef,
            className: 'board-input board-input-compact board-pick-manual-input',
            value: value,
            spellCheck: false,
            placeholder: t('repo.manualPlaceholder'),
            'aria-label': t('repo.manualPlaceholder'),
            disabled: busy === true,
            onChange: (event) => { setValue(event.target.value); setError('') },
            onKeyDown: onKeyDown,
          }),
          E('button', {
            type: 'button', className: 'board-btn board-btn-small',
            disabled: busy === true || value.trim() === '',
            onClick: () => { void submit() },
          }, busy === true ? t('status.loading') : t('repo.manualAdd')),
          E('button', {
            type: 'button', className: 'board-btn board-btn-small',
            disabled: busy === true,
            onClick: () => { setOpen(false); setError('') },
          }, t('confirm.cancel'))),
        error === '' ? null : E('div', { className: 'board-pick-manual-error' }, error))
    }

    function RepoSelect(props) {
      const t = props.t
      /* While the workspace is still being scanned the panel used to print "no
         repository found" — a verdict nobody had reached yet. A deep workspace
         scan takes seconds, so that premature verdict sat on screen long enough
         to look like the final answer. Loading shows loading; "not found" only
         shows once the scan came back empty. */
      if (props.loading === true) {
        return E('span', { className: 'board-repo-static' },
          E(Icon, { name: 'folder', size: 12 }),
          E('span', { className: 'board-repo-name' }, t('status.loading')))
      }
      /* A single repository still opens the switcher: its menu now carries
         "open another repository", which is the only way out of a workspace
         scan that found exactly one checkout. */
      if (props.repos.length === 0) {
        const only = null
        return E('span', { className: 'board-repo-static', title: only === null ? '' : only.path },
          E(Icon, { name: 'folder', size: 12 }),
          E('span', { className: 'board-repo-name' }, only === null ? t('repo.empty') : only.name))
      }
      /* The switcher is a button over a panel-internal menu, not a native
         <select>: the OS-drawn popup ignores the panel theme entirely (light
         system colours over a dark translucent panel) and was unreadable. */
      let current = null
      for (const repo of props.repos) { if (repo.path === props.value) { current = repo; break } }
      return E('span', { className: 'board-select-wrap', title: current === null ? t('repo.switch') : current.path },
        E(Icon, { name: 'folder', size: 12 }),
        E('button', {
          type: 'button',
          className: 'board-select board-select-btn board-select-repo',
          onClick: props.onOpenMenu,
        },
          E('span', { className: 'board-repo-name' },
            current === null ? t('repo.pick') : current.name + (current.branch === null || current.branch === undefined ? '' : ' · ' + current.branch)),
          E(Icon, { name: 'chevron', size: 12 })))
    }

    /* The history filters were the LAST native <select>s: their popup is drawn
       by the OS, so a dark translucent panel still got a light system list —
       reported on v0.5.4 ("only the one at the top was replaced"). Same
       treatment as the header switchers: a button over a panel-internal menu. */
    function FilterSelect(props) {
      const options = Array.isArray(props.options) ? props.options : []
      let current = options[0]
      for (const option of options) { if (option.value === props.value) { current = option; break } }
      const label = props.label + ': ' + (current === undefined ? '' : current.label)
      return E('button', {
        type: 'button',
        className: 'board-filter-select' + (props.value === '' ? '' : ' board-filter-on'),
        title: props.hint === undefined ? label : props.hint,
        onClick: (event) => { if (props.onOpenMenu !== undefined) props.onOpenMenu(event, options) },
      },
        E('span', { className: 'board-filter-label' }, label),
        E(Icon, { name: 'chevron', size: 11 }))
    }

    function RepoPicker(props) {
      const t = props.t
      const repos = props.repos
      return E('div', { className: 'board-picker' },
        E('div', { className: 'board-picker-title' }, repos.length === 0 ? t('repo.empty') : t('repo.pick')),
        E('div', { className: 'board-picker-sub' }, props.cwd),
        repos.map((repo) => E('button', {
          key: repo.path,
          type: 'button',
          className: 'board-picker-row',
          onClick: () => props.onPick(repo.path),
        },
          E('span', { className: 'board-picker-icon' }, E(Icon, { name: 'folder', size: 13 })),
          E('span', { className: 'board-picker-name' }, repo.name),
          repo.branch === null || repo.branch === undefined ? null : E('span', { className: 'board-badge' }, repo.branch),
          E('span', { className: 'board-picker-kind' }, repo.kind === 'workspace' ? t('repo.workspace') : repo.kind === 'manual' ? t('repo.manual') : t('repo.nested')),
          E('span', { className: 'board-picker-path' }, repo.path))),
        E(ManualRepoEntry, { t: t, onOpen: props.onOpenRepo }))
    }

    /* ============================== branch tree ============================== */

    function BranchRow(props) {
      const t = props.t
      const entry = props.entry
      const isHead = entry.head === true
      const kind = entry.tag === true ? 'tag' : entry.remote === true ? 'remote' : isHead ? 'head' : 'local'
      // A favorited branch wears a SOLID amber star everywhere it appears
      // (favorites section AND its home section) — before this the row kept
      // its plain kind glyph, so a starred branch read as "not favorited".
      const starred = props.starred === true
      const tone = starred ? 'warn' : kind === 'tag' ? 'warn' : kind === 'remote' ? 'violet' : kind === 'head' ? 'success' : 'accent'
      const glyph = kind === 'tag' ? 'tag' : kind === 'remote' ? 'cloud' : kind === 'head' ? 'star' : 'branch'
      const where = entry.upstream === null || entry.upstream === undefined ? entry.name : entry.name + ' → ' + entry.upstream
      // A single click only SELECTS (now with Shift/Ctrl+click multi-select —
      // the modifiers are resolved one level up in BranchTree): checking a
      // branch out is a real change of working tree, and a stray click in a
      // long list must not do that (reported on v0.3.7). Since v0.19.3 a
      // double-click BROWSES that branch's commit history (checkout moved into
      // the right-click menu), right-click has the whole menu.
      return E('div', {
        className: 'board-row board-row-' + kind + (props.selected === true ? ' board-row-selected' : ''),
        style: { paddingLeft: (BRANCH_INDENT_BASE + (props.depth === undefined ? 0 : props.depth) * BRANCH_INDENT_STEP) + 'px' },
        /* Rubber-band anchor: the marquee intersects [data-mkey] rows to
           rebuild the picked set (selKey = local:/remote:/tag: prefixed). */
        'data-mkey': props.selKey,
        title: where + ' · ' + t('branches.pickHint'),
        onClick: (event) => props.onPick(event, entry, props.selKey),
        onDoubleClick: () => { if (props.onBrowse !== undefined) props.onBrowse(entry) },
        onContextMenu: (event) => { event.preventDefault(); props.onMenu(event, entry) },
      },
        E('span', { className: 'board-row-icon board-tone-' + tone + (starred === true ? ' board-star-filled' : '') }, E(Icon, { name: glyph, size: 12 })),
        E('span', { className: 'board-row-label' }, props.label === undefined ? entry.name : props.label),
        // The inline "→ upstream" target was removed (v0.21.2): it ate the
        // label's width so long branch names truncated early, and the binding
        // is still one hover away (the row title keeps "name → upstream").
        // A bare 'W' told nobody anything (reported right after the section counts):
        // it means this branch is checked out in ANOTHER working tree, which is why
        // git refuses to check it out here. An icon plus a spelled-out tooltip says so.
        entry.worktree === null || entry.worktree === undefined ? null : E('span', {
          className: 'board-badge board-badge-muted board-badge-worktree',
          title: t('branches.worktree') + ': ' + entry.worktree,
        }, E(Icon, { name: 'folder', size: 10 })),
        entry.ahead > 0 ? E('span', { className: 'board-badge board-badge-ahead' }, '↑' + entry.ahead) : null,
        entry.behind > 0 ? E('span', { className: 'board-badge board-badge-behind' }, '↓' + entry.behind) : null)
    }

    function BranchTree(props) {
      const t = props.t
      const [filter, setFilter] = useState('')
      const [collapsed, setCollapsed] = useState(() => treeSectionsOf(readTreeState()))
      /* Multi-select (issue #13): the old single `picked` name becomes a Set of
         selKeys (`local:name` / `remote:name` / `tag:name` — the prefix keeps a
         branch and a tag that share a name from colliding). */
      const [picks, setPicks] = useState(() => new Set())
      /* v0.19.4: the Panel bumps clearSignal when ANOTHER list gains the
         selection (or a blank click clears everywhere) — drop ours. Monotonic
         epochs start at 0, so the mount pass never clears. */
      const treeClearSignal = props.clearSignal === undefined ? 0 : props.clearSignal
      const seenTreeClear = useRef(treeClearSignal)
      /* v0.19.4 echo guard: only USER gestures may flow up to the Panel — the
         mirror effect below reports picks exactly once per gesture. Reactive
         setPicks calls (the clear-signal effect above, the survival filter)
         must NOT re-enter the forwarder, or the epoch it bumps clears the
         selection the OTHER list just made (the T1b echo bug). */
      const reportGestureRef = useRef(false)
      useEffect(() => {
        if (seenTreeClear.current !== treeClearSignal) {
          seenTreeClear.current = treeClearSignal
          reportGestureRef.current = false
          setPicks((previous) => previous.size === 0 ? previous : new Set())
        }
      }, [treeClearSignal])
      const pickAnchor = useRef(null)
      const visibleRef = useRef([])
      const [foldedFolders, setFoldedFolders] = useState(() => {
        const stored = readTreeState()
        return stored !== null && typeof stored === 'object' && stored.folders !== null && typeof stored.folders === 'object'
          ? stored.folders
          : {}
      })
      /* Survive the remount a session switch performs (v0.13.1). */
      useEffect(() => {
        const stored = readTreeState()
        writeTreeState(Object.assign({}, stored, { sections: collapsed }))
      }, [collapsed])
      useEffect(() => {
        const stored = readTreeState()
        writeTreeState(Object.assign({}, stored, { folders: foldedFolders }))
      }, [foldedFolders])
      const branches = props.branches
      const needle = filter.trim().toLowerCase()
      const match = (name) => needle === '' || String(name).toLowerCase().indexOf(needle) >= 0
      const remotes = (branches === null ? [] : branches.remote).filter((entry) => match(entry.name))
      const tags = (branches === null ? [] : branches.tags).filter((entry) => match(entry.name))
      const favorites = Array.isArray(props.favorites) ? props.favorites : []
      // Favorited branches float to the top of the local list; the stable sort
      // keeps the alphabetical order inside each of the two groups, so both the
      // favorites section and the local tree show the starred rows first.
      const locals = (branches === null ? [] : branches.local).filter((entry) => match(entry.name))
        .sort((a, b) => (favorites.indexOf(a.name) >= 0 ? 0 : 1) - (favorites.indexOf(b.name) >= 0 ? 0 : 1))
      /* The HEAD row acts like a branch row since v0.19.3: click selects,
         double-click browses the current branch's history, right-click opens
         the same row menu (quick jump back to HEAD lives there). */
      const headEntry = locals.find((entry) => entry.head === true) || null
      /* v0.19.9: remote rows group by their path BELOW the "<remote>/" prefix;
         the full name still drives every selKey/menu/checkout path. */
      const remoteStrip = remoteTreeStripOf(remotes.map((entry) => entry.name))
      const remoteNameOf = (entry) => {
        const name = String(entry.name)
        return remoteStrip !== '' && name.startsWith(remoteStrip) === true ? name.slice(remoteStrip.length) : name
      }
      /* A refresh that makes a picked ref disappear must not keep it selected. */
      useEffect(() => {
        reportGestureRef.current = false
        setPicks((previous) => {
          if (previous.size === 0) return previous
          const alive = new Set()
          for (const entry of locals) alive.add(branchSelKeyOf(entry))
          for (const entry of remotes) alive.add(branchSelKeyOf(entry))
          for (const entry of tags) alive.add(branchSelKeyOf(entry))
          const next = new Set()
          for (const key of previous) {
            if (alive.has(key) === true) next.add(key)
          }
          return next.size === previous.size ? previous : next
        })
      }, [branches])
      /* Report the picks up to the Panel on every change (a plain effect — a
         render-time call would trip the hooks rules): the rail reads them so
         its buttons can act on the selection instead of only on HEAD. */
      useEffect(() => {
        if (reportGestureRef.current !== true) return
        reportGestureRef.current = false
        if (props.onPicksChange !== undefined) props.onPicksChange(picks)
      }, [picks])
      /**
       * Branch names nest on '/', the way an IDE shows a branch namespace: clicking a
       * row only SELECTS it (checking out rewrites the working tree), so the row
       * carries the selection and a double-click does the checkout.
       */
      /* nameOf (v0.19.9) lets the remote section group by its name WITHOUT the
         "<remote>/" prefix (see remoteTreeStripOf) while every row keeps its
         full entry.name for selection, menus and checkout. */
      const forestOf = (entries, nameOf) => {
        const labelOf = nameOf === undefined ? (entry) => entry.name : nameOf
        const root = { folders: new Map(), leaves: [] }
        for (const entry of entries) {
          const parts = String(labelOf(entry)).split('/')
          let node = root
          for (let index = 0; index < parts.length - 1; index += 1) {
            const key = parts[index]
            if (node.folders.has(key) === false) node.folders.set(key, { folders: new Map(), leaves: [] })
            node = node.folders.get(key)
          }
          node.leaves.push({ entry: entry, label: parts[parts.length - 1] })
        }
        return root
      }
      const countLeaves = (node) => node.leaves.length + Array.from(node.folders.values()).reduce((sum, child) => sum + countLeaves(child), 0)
      /* Depth-first flatten in the EXACT order the tree renders them: expanded
         folders before their leaves. Shift-ranges and Ctrl+A walk this one
         order; folded folders contribute nothing (their rows are not shown). */
      const flatLeaves = (node, prefix, depth, out) => {
        for (const name of Array.from(node.folders.keys()).sort()) {
          const id = prefix === '' ? name : prefix + '/' + name
          if (foldedFolders[id] !== true) flatLeaves(node.folders.get(name), id, depth + 1, out)
        }
        for (const leaf of node.leaves) out.push({ entry: leaf.entry, label: leaf.label, depth: depth })
        return out
      }
      const handlePick = useCallback((event, entry, selKey) => {
        reportGestureRef.current = true
        const ordered = visibleRef.current.map((leaf) => branchSelKeyOf(leaf.entry))
        if (event.shiftKey === true) {
          /* No anchor yet (fresh tree, nothing clicked): VS Code semantics —
             the range starts at the FIRST visible row, so a first-click Shift
             still multi-selects instead of silently degrading to single. */
          const anchorKey = pickAnchor.current !== null ? pickAnchor.current : ordered[0]
          const from = ordered.indexOf(anchorKey)
          const to = ordered.indexOf(selKey)
          if (from >= 0 && to >= 0) {
            const low = Math.min(from, to)
            const high = Math.max(from, to)
            const next = new Set(picks)
            for (let index = low; index <= high; index += 1) next.add(ordered[index])
            setPicks(next)
            return
          }
        }
        if (isToggleModifier(event) === true) {
          const next = new Set(picks)
          if (next.has(selKey) === true) next.delete(selKey)
          else next.add(selKey)
          pickAnchor.current = selKey
          setPicks(next)
          return
        }
        pickAnchor.current = selKey
        setPicks(new Set([selKey]))
      }, [picks])
      const branchRow = (entry, label, depth) => E(BranchRow, {
        key: 'row:' + branchSelKeyOf(entry), entry: entry, label: label, depth: depth, t: t,
        selKey: branchSelKeyOf(entry),
        selected: picks.has(branchSelKeyOf(entry)) === true,
        starred: entry.tag !== true && entry.remote !== true && favorites.indexOf(entry.name) >= 0,
        onPick: handlePick,
        onBrowse: props.onBrowse, onMenu: onRowMenu,
      })
      const rowsOf = (node, prefix, depth) => {
        const out = []
        for (const name of Array.from(node.folders.keys()).sort()) {
          const id = prefix === '' ? name : prefix + '/' + name
          const open = foldedFolders[id] !== true
          const child = node.folders.get(name)
          out.push(E('div', { className: 'board-branch-folder', key: 'dir:' + id },
            E('button', {
              type: 'button', className: 'board-folder-head',
              style: { paddingLeft: (BRANCH_INDENT_BASE + depth * BRANCH_INDENT_STEP) + 'px' },
              onClick: () => setFoldedFolders((previous) => Object.assign({}, previous, { [id]: previous[id] !== true })),
            },
              E('span', { className: 'board-chevron' + (open ? ' board-chevron-open' : '') }, E(Icon, { name: 'chevron', size: 10 })),
              E('span', { className: 'board-folder-name' }, name),
              E('span', { className: 'board-count' }, String(countLeaves(child)))),
            open ? rowsOf(child, id, depth + 1) : null))
        }
        for (const leaf of node.leaves) out.push(branchRow(leaf.entry, leaf.label, depth))
        return out
      }
      /* ns (v0.19.9) namespaces the fold ids of a grouped section ("remote/…")
         so its folders remember their state independently of the local ones. */
      const section = (key, title, entries, decorate, grouped, ns, nameOf) => E('div', { className: 'board-section', key: key },
        E('button', {
          type: 'button', className: 'board-section-head',
          onClick: () => setCollapsed((previous) => Object.assign({}, previous, { [key]: !previous[key] })),
        },
          E('span', { className: 'board-chevron' + (collapsed[key] === true ? '' : ' board-chevron-open') }, E(Icon, { name: 'chevron', size: 12 })),
          // No count here: a bare digit next to the section name read as another
          // column instead of a total (reported on v0.3.10).
          E('span', null, title)),
        collapsed[key] === true ? null : E('div', { className: 'board-section-body' },
          grouped === true
            ? rowsOf(forestOf(entries.map((entry) => decorate(entry)), nameOf), ns || '', 0)
            : entries.map((entry) => branchRow(decorate(entry), undefined, 0))))
      /* Render-order mirror for Shift-ranges and Ctrl+A, plus the selKey→entry
         lookup the right-click menu and the Delete key resolve through. */
      const visibleLeaves = []
      if (favorites.length > 0) flatLeaves(forestOf(locals.filter((entry) => favorites.indexOf(entry.name) >= 0)), '', 0, visibleLeaves)
      flatLeaves(forestOf(locals), '', 0, visibleLeaves)
      /* Same tree, same prefix namespace the section renders with — Shift-ranges
         and Ctrl+A must walk the EXACT order rows are shown in. */
      const tagDecorated = tags.map((entry) => Object.assign({}, entry, { tag: true }))
      flatLeaves(forestOf(remotes.map((entry) => Object.assign({}, entry, { remote: true })), remoteNameOf), 'remote', 0, visibleLeaves)
      for (const entry of tagDecorated) visibleLeaves.push({ entry: entry, label: undefined, depth: 0 })
      visibleRef.current = visibleLeaves
      const entryBySelKey = new Map()
      for (const entry of locals) entryBySelKey.set(branchSelKeyOf(entry), { selKey: branchSelKeyOf(entry), kind: 'local', name: entry.name, entry: entry })
      for (const entry of remotes) {
        const decorated = Object.assign({}, entry, { remote: true })
        entryBySelKey.set(branchSelKeyOf(decorated), { selKey: branchSelKeyOf(decorated), kind: 'remote', name: entry.name, entry: decorated })
      }
      for (const entry of tagDecorated) entryBySelKey.set(branchSelKeyOf(entry), { selKey: branchSelKeyOf(entry), kind: 'tag', name: entry.name, entry: entry })
      const pickedEntries = () => {
        const entries = []
        for (const key of picks) {
          const found = entryBySelKey.get(key)
          if (found !== undefined) entries.push(found)
        }
        return entries
      }
      const onRowMenu = (event, entry) => {
        const selKey = branchSelKeyOf(entry)
        // Right-clicking a row that is part of a multi-select acts on the WHOLE
        // selection; anything else collapses to the ordinary single-row menu.
        if (picks.has(selKey) === true && picks.size > 1 && props.onBranchMenu !== undefined) {
          props.onBranchMenu(event, entry, pickedEntries())
          return
        }
        props.onBranchMenu(event, entry, null)
      }
      /* v0.19.3: the tree rubber-bands like the other two lists (shared hook).
         Tree rows have no fixed height and render unfolded-only, so the row
         rects are a LIVE DOM measure over the [data-mkey] rows BranchRow
         carries; section/folder headers are buttons and never start a drag.
         Favorited branches render twice (favorites + local sections) — both
         map to one selKey, so a Set dedupes them for free. */
      const treeHostRef = useRef(null)
      const treeScrollRef = useRef(null)
      const treeMarquee = useRubberBand({
        scrollRef: treeScrollRef,
        drawRef: treeHostRef,
        rectsOf: () => {
          const host = treeScrollRef.current
          if (host === null) return []
          const hostRect = host.getBoundingClientRect()
          const rects = []
          host.querySelectorAll('[data-mkey]').forEach((row) => {
            const rect = row.getBoundingClientRect()
            rects.push({ key: row.getAttribute('data-mkey'), top: rect.top - hostRect.top + host.scrollTop, bottom: rect.bottom - hostRect.top + host.scrollTop })
          })
          return rects
        },
        onPick: (keys) => { reportGestureRef.current = true; setPicks(new Set(keys)) },
      })
      /* List-scope keyboard: Ctrl/Cmd+C copies the picked names, Delete asks
         Panel for a grouped delete (head branches are skipped — git refuses
         them anyway), Ctrl+A selects every visible row, Esc clears. */
      const onTreeKeyDown = (event) => {
        if (isTypingTarget(event.target) === true) return
        const mod = isToggleModifier(event)
        if (mod === true && (event.key === 'c' || event.key === 'C')) {
          if (picks.size === 0 || props.onCopyValues === undefined) return
          event.preventDefault()
          props.onCopyValues(pickedEntries().map((item) => item.name))
          return
        }
        if (event.key === 'Delete' || event.key === 'Backspace') {
          if (picks.size === 0 || props.onDeleteEntries === undefined) return
          const entries = pickedEntries().filter((item) => item.kind !== 'local' || item.entry.head !== true)
          if (entries.length === 0) return
          event.preventDefault()
          props.onDeleteEntries(entries)
          return
        }
        if (mod === true && (event.key === 'a' || event.key === 'A')) {
          event.preventDefault()
          /* Ctrl+A is a selection gesture, not a local repaint: without this
             flag the forwarder below would stay silent, the Panel owner would
             remain 'changes', and the next change-list click would leave the
             tree's highlight and the change row selected at once. */
          reportGestureRef.current = true
          setPicks(new Set(visibleLeaves.map((leaf) => branchSelKeyOf(leaf.entry))))
          return
        }
        if (event.key === 'Escape') {
          reportGestureRef.current = true
          setPicks(new Set())
        }
      }
      return E('div', {
        className: 'board-tree',
        ref: treeHostRef,
        tabIndex: 0,
        onKeyDown: onTreeKeyDown,
        onPointerDownCapture: (event) => {
          if (isTypingTarget(event.target) === false) event.currentTarget.focus({ preventScroll: true })
        },
      },
        E('div', { className: 'board-search' },
          E('input', {
            className: 'board-input board-input-compact', value: filter, spellCheck: false,
            placeholder: t('branches.filter'),
            onChange: (event) => setFilter(event.target.value),
          })),
        E('div', {
          className: 'board-tree-scroll',
          ref: treeScrollRef,
          onPointerDown: treeMarquee.onPointerDown,
          onClickCapture: (event) => {
            if (treeMarquee.swallowRef.current === true) { event.preventDefault(); event.stopPropagation(); return }
            /* v0.19.4: a blank click (not on a branch row or a control) clears
               the picks here AND everywhere else — "selection follows the last
               gesture". The Set goes up through the same forwarder a row click
               uses, so the other two lists reset as well. */
            const target = event.target
            if (target instanceof Element && target.closest('[data-mkey],button,input,textarea,select,a') === null) {
              reportGestureRef.current = true
              setPicks(new Set())
            }
          },
        },
          headEntry === null ? E('div', { className: 'board-section-head board-section-head-static' }, t('branches.head')) : E('div', {
            className: 'board-section-head board-section-head-static board-head-branch',
            title: headEntry.name + ' · ' + t('branches.headHint'),
            onClick: (event) => { event.stopPropagation(); handlePick(event, headEntry, branchSelKeyOf(headEntry)) },
            onDoubleClick: () => { if (props.onBrowse !== undefined) props.onBrowse(headEntry) },
            onContextMenu: (event) => { event.preventDefault(); onRowMenu(event, headEntry) },
          }, t('branches.head')),
          favorites.length === 0 ? null : section('favorites', t('branches.favorites'), locals.filter((entry) => favorites.indexOf(entry.name) >= 0), (entry) => entry),
          section('local', t('branches.local'), locals, (entry) => entry, true),
          section('remote', t('branches.remote'), remotes, (entry) => Object.assign({}, entry, { remote: true }), true, 'remote', remoteNameOf),
          section('tags', t('branches.tags'), tags, (entry) => Object.assign({}, entry, { tag: true }))),
        E(MarqueeBox, { box: treeMarquee.box }))
    }

    /* ============================== changes ============================== */

    /* Project only when a response changes. Statistics and callbacks never
       become inputs to sorting, directory construction or row offsets. */
    function projectChangeFiles(previous, changes) {
      const groups = {}
      const files = new Map()
      let unchanged = previous !== null
      for (const group of CHANGE_GROUP_KEYS) {
        const entries = changes === null || changes === undefined || changes[group] === undefined ? EMPTY_CHANGE_FILES : changes[group]
        const old = previous === null ? undefined : previous.groups[group]
        let same = old !== undefined && old.length === entries.length
        const projected = []
        for (let index = 0; index < entries.length; index += 1) {
          const entry = entries[index]
          files.set(group + ':' + entry.path, entry)
          const before = old === undefined ? undefined : old[index]
          if (before === undefined || before.path !== entry.path || before.index !== entry.index || before.worktree !== entry.worktree) same = false
          projected.push({ path: entry.path, index: entry.index, worktree: entry.worktree })
        }
        groups[group] = same ? old : projected
        if (same === false) unchanged = false
      }
      return { groups: unchanged ? previous.groups : groups, files: files }
    }

    function sortChangeFiles(entries, sortKey) {
      if (sortKey === 'path') return entries.slice().sort((a, b) => a.path.localeCompare(b.path))
      if (sortKey === 'name') return entries.slice().sort((a, b) => baseName(a.path).localeCompare(baseName(b.path)) || a.path.localeCompare(b.path))
      if (sortKey === 'status') return entries.slice().sort((a, b) => (a.index + a.worktree).localeCompare(b.index + b.worktree) || a.path.localeCompare(b.path))
      return entries
    }

    function buildChangeStructure(previous, groups, groupBy, sortKey) {
      const out = []
      for (const group of CHANGE_GROUP_KEYS) {
        const input = groups[group]
        const old = previous === null ? undefined : previous.groups.find((entry) => entry.group === group)
        if (old !== undefined && old.input === input && previous.groupBy === groupBy && previous.sortKey === sortKey) {
          out.push(old)
          continue
        }
        const sorted = old !== undefined && old.input === input && previous.sortKey === sortKey ? old.sorted : sortChangeFiles(input, sortKey)
        let forest = null
        if (groupBy === 'dir' && sorted.length > 0) {
          const source = buildDirForest(sorted, group)
          const cacheNode = (node) => {
            const children = source.sortedChildren(node).map(cacheNode)
            return { path: node.path, files: node.files, children: children, count: node.files.length + children.reduce((sum, child) => sum + child.count, 0) }
          }
          forest = { roots: source.roots.map(cacheNode), rootFiles: source.rootFiles }
        }
        out.push({ group: group, input: input, sorted: sorted, forest: forest })
      }
      return { groups: out, groupBy: groupBy, sortKey: sortKey }
    }

    function expandChangeRows(structure, foldedDirs) {
      const rows = []
      const orderedKeys = []
      const emitFile = (group, file, depth) => {
        const key = group + ':' + file.path
        rows.push({ kind: 'row', key: key, group: group, path: file.path, depth: depth, h: ITEM_HEIGHTS.row })
        if (group !== 'ignored') orderedKeys.push(key)
      }
      for (const entry of structure.groups) {
        const group = entry.group
        if (entry.sorted.length === 0) continue
        rows.push({ kind: 'group', key: 'group:' + group, group: group, count: entry.sorted.length, h: ITEM_HEIGHTS.group })
        if (entry.forest === null) {
          for (const file of entry.sorted) emitFile(group, file, -1)
          continue
        }
        const emitFolder = (node, depth, parentLen) => {
          const dir = node.path.join('/')
          const id = group + '|' + dir
          const open = foldedDirs[id] !== true
          rows.push({ kind: 'folder', key: 'folder:' + id, group: group, dir: dir, id: id, depth: depth, label: node.path.slice(parentLen).join('/'), count: node.count, open: open, h: ITEM_HEIGHTS.folder })
          if (open === false) return
          for (const child of node.children) emitFolder(child, depth + 1, node.path.length)
          for (const file of node.files) emitFile(group, file, depth)
        }
        const rootFiles = entry.forest.rootFiles
        if (rootFiles.length > 0) {
          const id = group + '|/'
          const open = foldedDirs[id] !== true
          rows.push({ kind: 'folder', key: 'folder:' + id, group: group, dir: '', id: id, depth: 0, label: null, count: rootFiles.length, open: open, h: ITEM_HEIGHTS.folder })
          if (open) for (const file of rootFiles) emitFile(group, file, 0)
        }
        for (const node of entry.forest.roots) emitFolder(node, 0, 0)
      }
      return { rows: rows, orderedKeys: orderedKeys }
    }

    function changeRowOffsets(rows) {
      const offsets = [0]
      for (const row of rows) offsets.push(offsets[offsets.length - 1] + row.h)
      return offsets
    }

    /* A row consumes current data, language and every operation it receives. */
    const ChangeRow = memo(function ChangeRow(props) {
      const t = props.t
      const item = props.item
      const raw = item.index === '?' ? '?' : (item.index + item.worktree).trim()
      // Ignored rows are informational: their status letter is their own, and the
      // stage/discard buttons below would silently do nothing (git needs -f).
      const readOnly = props.group === 'ignored'
      const status = readOnly ? 'I' : (raw === '' ? 'M' : raw.charAt(0))
      /* Tree depth in dir-grouped mode (-1 = flat): every level under a
         folder head indents one 12px step past the base 26px. */
      const depth = typeof props.depth === 'number' ? props.depth : -1
      return E('div', {
        className: 'board-row board-row-file' + (props.selected === true ? ' board-row-selected' : '') + (depth >= 0 ? ' board-row-nested' : ''),
        'data-group': props.group,
        style: depth >= 0 ? { paddingLeft: (26 + depth * 12) + 'px' } : undefined,
        title: item.origPath === undefined ? item.path : item.origPath + ' → ' + item.path,
        /* The click is handled ONE level up (ChangesPanel): plain click only
           selects, DOUBLE-click opens the diff (v0.18.3 — one interaction model
           across every list). */
        onClick: (event) => props.onRowClick(event, item, props.group),
        onDoubleClick: () => props.onDblClick(item, props.group),
        onContextMenu: (event) => { event.preventDefault(); props.onMenu(event, item, props.group) },
      },
        FileTypeGlyph({ path: item.path }),
        E('span', { className: 'board-file-status board-file-status-' + (status === '?' ? 'U' : status) }, status),
        // An ignored DIRECTORY comes back as "dist/" (ls-files --directory), whose
        // basename is empty — show the whole path instead of a blank label.
        E('span', { className: 'board-row-label' }, item.path.slice(-1) === '/' ? item.path : baseName(item.path)),
        // In dir-grouped mode the folder head already names the directory —
        // repeating the full path at the end of every nested row is what made
        // the tree read as a flat list (v0.18.5). Flat modes keep it.
        depth >= 0 ? null : E('span', { className: 'board-row-sub board-row-dir' }, item.path.slice(-1) === '/' ? '' : dirName(item.path)),
        item.additions > 0 ? E('span', { className: 'board-stat-add' }, '+' + item.additions) : null,
        item.deletions > 0 ? E('span', { className: 'board-stat-del' }, '-' + item.deletions) : null,
        readOnly ? null : (props.group === 'staged'
          ? E('button', { type: 'button', className: 'board-mini', title: props.unstageLabel, onClick: (event) => { event.stopPropagation(); props.onUnstage(item) } }, E(Icon, { name: 'minus', size: 12 }))
          : E('button', { type: 'button', className: 'board-mini', title: props.stageLabel, onClick: (event) => { event.stopPropagation(); props.onStage(item) } }, E(Icon, { name: 'plus', size: 12 }))),
        readOnly ? null : E('button', { type: 'button', className: 'board-mini board-mini-discard', title: props.discardLabel, onClick: (event) => { event.stopPropagation(); props.onDiscard(item, props.group) } }, E(Icon, { name: 'undo', size: 12 })))
    }, (prev, next) => prev.item === next.item && prev.group === next.group && prev.t === next.t && prev.stageLabel === next.stageLabel && prev.unstageLabel === next.unstageLabel && prev.discardLabel === next.discardLabel && prev.selected === next.selected && prev.depth === next.depth && prev.onRowClick === next.onRowClick && prev.onDblClick === next.onDblClick && prev.onMenu === next.onMenu && prev.onStage === next.onStage && prev.onUnstage === next.onUnstage && prev.onDiscard === next.onDiscard)

    const AI_COMMIT_LANG_KEY = 'dsh-git-board:ai-commit-lang'
    let aiCommitLangCache = null
    const aiCommitLangListeners = new Set()

    function readAiCommitLang() {
      if (aiCommitLangCache !== null) return aiCommitLangCache
      try {
        const raw = localStorage.getItem(AI_COMMIT_LANG_KEY)
        if (raw) {
          const parsed = JSON.parse(raw)
          if (parsed && typeof parsed.zh === 'boolean' && typeof parsed.en === 'boolean') {
            aiCommitLangCache = { zh: parsed.zh, en: parsed.en }
            return aiCommitLangCache
          }
        }
      } catch (error) { void error }
      aiCommitLangCache = { zh: true, en: false }
      return aiCommitLangCache
    }

    function writeAiCommitLang(next) {
      const normalized = { zh: next.zh === true, en: next.en === true }
      aiCommitLangCache = normalized
      try { localStorage.setItem(AI_COMMIT_LANG_KEY, JSON.stringify(normalized)) } catch (error) { void error }
      for (const listener of aiCommitLangListeners) {
        try { listener(normalized) } catch (error) { void error }
      }
      return normalized
    }

    function aiLangDirectiveOf(lang) {
      if (lang.zh && lang.en) {
        return 'Write a bilingual commit message with Chinese and English parallel translation: provide the complete commit message in Simplified Chinese first, followed by one blank line and the corresponding English translation.'
      }
      if (lang.zh) return 'Write the commit message in Simplified Chinese (简体中文).'
      if (lang.en) return 'Write the commit message in English.'
      return ''
    }

    function useAiCommitLang() {
      const [lang, setLang] = useState(readAiCommitLang)
      useEffect(() => {
        const sync = (next) => setLang(next)
        aiCommitLangListeners.add(sync)
        setLang(readAiCommitLang())
        return () => { aiCommitLangListeners.delete(sync) }
      }, [])
      const toggle = useCallback((key, checked) => {
        const cur = readAiCommitLang()
        writeAiCommitLang(Object.assign({}, cur, { [key]: checked === true }))
      }, [])
      return [lang, toggle]
    }

    function ChangesPanel(props) {
      const t = props.t
      const summary = props.summary
      /* The panel-side model picker (issue #19) rides the official model
         directories, soft-injected into a module ref at apply time — see
         ModelRoutePicker for why a bare ctx property read cannot work. */
      const [message, setMessage] = useState('')
      const [amend, setAmend] = useState(false)
      const [compactMore, setCompactMore] = useState(false)
      const [collapsed, setCollapsed] = useState(() => {
        const stored = readTreeState()
        return stored !== null && typeof stored === 'object' && stored.changesCollapsed === true
      })
      /* Same remount-survival as the branch sections (v0.13.1). */
      useEffect(() => {
        const stored = readTreeState()
        writeTreeState(Object.assign({}, stored, { changesCollapsed: collapsed === true }))
      }, [collapsed])
      /* AI-written message (issue #6). The draft is kept so the write can be
         undone, and an existing draft is never overwritten without a word. */
      const [aiBusy, setAiBusy] = useState(false)
      const [aiNote, setAiNote] = useState(null)
      const [aiAsk, setAiAsk] = useState(false)
      const [aiUndo, setAiUndo] = useState(null)
      /* The fixed route a failed call actually used, when the settings card
         pinned one (issue #36). Non-null only after a failure. */
      const [aiFixed, setAiFixed] = useState(null)
      /* Staging a checkpoint turn may prefill an EMPTY commit box. Panel owns
         the checkpoint list, so it reaches the message state through this
         ref; a non-empty draft is never overwritten (returns false). */
      useEffect(() => {
        const target = props.prefillRef
        if (target === undefined || target === null) return undefined
        target.current = (text) => {
          if (message !== '') return false
          setMessage(text)
          setAiNote(null)
          return true
        }
        return () => { if (target.current !== null) target.current = null }
      }, [message, props.prefillRef])
      // 'flat' keeps git's own grouping (staged / changes / untracked); 'dir'
      // clusters each group's files under their folder, the way "Group by:
      // Directory" does in an IDE. Folders are addressed by <group>|<dir>, so a
      // refresh never loses which ones the user folded away.
      // Lifted to the panel (v0.15): the "..." menu drives the same state, so
      // the header toggle and the menu can never disagree. The alias pair keeps
      // the body reads below untouched.
      const groupBy = props.groupBy === 'dir' ? 'dir' : 'flat'
      const setGroupBy = props.onGroupBy
      const sortKey = props.sortKey === undefined ? 'git' : props.sortKey
      /* foldedDirs lifted too (v0.16.1): the header row lost its four buttons —
         everything they did lives in the ⋯ menu now, so the menu drives this
         state directly through props. */
      const foldedDirs = props.foldedDirs === undefined ? EMPTY_FOLDED_DIRS : props.foldedDirs
      const setFoldedDirs = props.onFoldedDirs
      /* ---- multi-select (issue #13): the state lives in Panel so the right-click
         menu and the keyboard shortcuts can act on it; this panel renders it,
         feeds it from clicks/drag, and mirrors it onto row classes. ---- */
      const selection = props.selection === undefined ? EMPTY_SELECTION : props.selection
      const setSelection = props.onSelectionChange
      const anchorRef = props.anchorRef
      /* The parent hands us fresh arrow functions on every render (its own
         state changes constantly while the list does not). Rows are memoised
         on handler identity, so passing those arrows straight through defeated
         that memo. The stable wrappers below read the LATEST callback from a
         ref when invoked: rows keep one identity, yet stage/diff/menu always
         act with the current closure. */
      const latestPropsRef = useRef(props)
      latestPropsRef.current = props
      const stableOnDiff = useCallback((item, group) => {
        const onDiff = latestPropsRef.current.onDiff
        if (typeof onDiff === 'function') onDiff(item, group)
      }, [])
      const stableOnStage = useCallback((item) => {
        const onStage = latestPropsRef.current.onStage
        if (typeof onStage === 'function') onStage(item)
      }, [])
      const stableOnUnstage = useCallback((item) => {
        const onUnstage = latestPropsRef.current.onUnstage
        if (typeof onUnstage === 'function') onUnstage(item)
      }, [])
      const stableOnDiscard = useCallback((item, group) => {
        const onDiscard = latestPropsRef.current.onDiscard
        if (typeof onDiscard === 'function') onDiscard(item, group)
      }, [])
      const stableOnChangeMenu = useCallback((event, item, group) => {
        const onChangeMenu = latestPropsRef.current.onChangeMenu
        if (typeof onChangeMenu === 'function') onChangeMenu(event, item, group)
      }, [])
      const changeItemsRef = useRef(null)
      const changeOffsetsRef = useRef(null)
      const changeOrderRef = useRef(EMPTY_CHANGE_FILES)
      /* The marquee lives in the shared useRubberBand hook (v0.19.3: history
         and the branch tree drag the same way). changesHostRef is the DRAW
         host — the hook comment explains why the paint rect must be the list
         wrapper's, not the scroll container's (v0.19.2 offset report). */
      const changesHostRef = useRef(null)
      /* Rows in their RENDER order (the order windowing flattens them into) —
         Shift-click spans follow what the eye sees, not the git order. */
      const orderedRowKeys = () => changeOrderRef.current
      const handleRowClick = useCallback((event, item, group) => {
        const key = group + ':' + item.path
        /* Read selection inside the updater so visible rows keep stable handlers. */
        if (event.shiftKey === true && anchorRef !== undefined) {
          const ordered = orderedRowKeys()
          /* Anchor falls back to the FIRST row (VS Code semantics): a Shift
             click on a fresh list must multi-select, not degrade to single. */
          const anchorKey = anchorRef.current !== null ? anchorRef.current : ordered[0]
          const from = ordered.indexOf(anchorKey)
          const to = ordered.indexOf(key)
          if (from >= 0 && to >= 0) {
            const low = Math.min(from, to)
            const high = Math.max(from, to)
            setSelection((previous) => {
              const next = new Set(previous)
              for (let index = low; index <= high; index += 1) next.add(ordered[index])
              return selectionSetOf(previous, next)
            })
          }
          /* Shift is a multi-select modifier: it must never switch the diff
             pane, even when the anchor row is no longer in the list. */
          return
        }
        if (isToggleModifier(event) === true) {
          anchorRef.current = key
          setSelection((previous) => {
            const next = new Set(previous)
            if (next.has(key) === true) next.delete(key)
            else next.add(key)
            return next
          })
          return
        }
        anchorRef.current = key
        /* Plain click ONLY selects; double-click opens the diff (matching HistoryList & CommitDetail). */
        setSelection((previous) => previous.size === 1 && previous.has(key) === true ? previous : new Set([key]))
      }, [setSelection, anchorRef])
      /* Rubber-band selection now comes from the shared useRubberBand hook
         (see its comment): the fixed row heights + the prefix-sum offsets
         still turn a pixel span back into row keys without any DOM rows —
         the indexed query below also covers rows outside the DOM window. */
      const changes = summary === null ? null : summary.changes
      const conflicted = changes === null ? EMPTY_CHANGE_FILES : changes.conflicted
      const staged = changes === null ? EMPTY_CHANGE_FILES : changes.staged
      const unstaged = changes === null ? EMPTY_CHANGE_FILES : changes.unstaged
      const untracked = changes === null ? EMPTY_CHANGE_FILES : changes.untracked
      const ignored = changes === null || changes.ignored === undefined ? EMPTY_CHANGE_FILES : changes.ignored
      const total = conflicted.length + staged.length + unstaged.length + untracked.length
      const [aiLang, toggleAiLang] = useAiCommitLang()
      const aiRun = async () => {
        setAiAsk(false)
        setAiBusy(true)
        setAiNote(null)
        setAiFixed(null)
        /* Read outside the try: the failure branch needs it to explain which
           route the call actually used (issue #36). */
        const settings = props.commitSettings === undefined ? { model: '', reasoning: '', prompt: '' } : props.commitSettings
        try {
          /* `base` carries the picked repository ({ cwd, repoRoot }) exactly like
             every other request: without it the host resolves the repository from
             the session cwd, which need not be one (several sibling repos). */
          const langDirective = aiLangDirectiveOf(readAiCommitLang())
          const basePrompt = typeof settings.prompt === 'string' ? settings.prompt.trim() : ''
          const draftNote = typeof message === 'string' ? message.trim() : ''
          const draftDirective = draftNote !== ''
            ? 'User notes / draft from the commit box (treat as additional guidance and refine/incorporate accurately with the diff):\n' + draftNote
            : ''
          const effectivePrompt = [langDirective, basePrompt, draftDirective].filter(Boolean).join('\n\n')
          const route = effectiveAiRouteOf(props.sessionId, settings)
          const data = await props.request('commit-message', Object.assign(
            {},
            props.base === undefined ? { cwd: props.cwd } : props.base,
            {
              sessionId: props.sessionId,
              model: route.model,
              reasoningEffort: route.reasoning,
              prompt: effectivePrompt,
            },
          ))
          setAiUndo(message === '' ? null : message)
          setMessage(typeof data.message === 'string' ? data.message : '')
          /* Say what the model did NOT see, instead of quietly sending less. */
          const input = data.input === undefined ? {} : data.input
          const incomplete = input.truncated === true || (typeof input.dropped === 'number' && input.dropped > 0) || data.promptTruncated === true
          setAiNote(incomplete === true ? t('changes.aiNotice') : null)
        } catch (error) {
          const code = error !== null && error !== undefined && typeof error.code === 'string' ? error.code : 'unknown'
          setAiNote(t('changes.aiFailed') + ' [' + code + '] ' + String(error && error.message ? error.message : error))
          /* Issue #36: a fixed commitModel in the settings card bypasses the
             session route the capsule above writes, so 'I switched models and
             it still fails' was the expected outcome, not a surprise. Say it,
             and offer the way back in the same place. */
          setAiFixed(typeof settings.model === 'string' && settings.model !== '' ? settings.model : null)
        } finally {
          setAiBusy(false)
        }
      }
      /* The way out of the mismatch above: clear the pinned model and let the
         call follow the session route like the capsule promises. Writes the
         same row Config the settings card writes (no second store). */
      const aiFollowSession = () => {
        setAiFixed(null)
        const outcome = writeRailField('commitModel', '')
        const refused = outcome === null || outcome === undefined || outcome.sent !== true
        setAiNote(refused === true ? t('settings.rail.writeFailed') : t('changes.aiFollowed'))
        if (refused === true || outcome.settled === undefined) return
        void outcome.settled.then((accepted) => {
          if (accepted !== true) setAiNote(t('settings.rail.writeFailed'))
        })
      }
      const nothingStaged = staged.length === 0 && amend !== true
      const commitDisabled = message.trim() === '' || props.busy === true || nothingStaged
      const commitHint = nothingStaged ? t('changes.stageRequired') : undefined
      const submit = async (push) => {
        if (message.trim() === '' || props.busy === true || (typeof staged !== 'undefined' && staged.length === 0 && amend !== true)) return false
        const draft = message
        const amendDraft = amend
        const data = await props.onCommit(draft, amendDraft, push === true)
        if (data === undefined) return false
        /* Only clear what this submit owned: a failed commit keeps the draft,
           and text typed while the request was in flight is never clobbered. */
        setMessage((current) => (current === draft ? '' : current))
        setAmend((current) => (current === amendDraft ? false : current))
        return true
      }
      const stageLabel = t('action.stage')
      const unstageLabel = t('action.unstage')
      const discardLabel = t('action.discard')
      const commitLabel = staged.length > 0 ? t('changes.commit') + ' (' + staged.length + ')' : t('changes.commit')
      const entryRow = (row) => E(ChangeRow, {
        key: row.key, item: changeProjection.files.get(row.key), group: row.group, t: t,
        stageLabel: stageLabel, unstageLabel: unstageLabel, discardLabel: discardLabel,
        depth: row.depth,
        selected: selection.has(row.key) === true,
        onRowClick: handleRowClick,
        onDblClick: stableOnDiff,
        onStage: stableOnStage, onUnstage: stableOnUnstage, onDiscard: stableOnDiscard, onMenu: stableOnChangeMenu,
      })
      /* Windowing: the change list is flattened into (group-head | folder-head
         | row) items with FIXED heights (see ITEM_HEIGHTS + the CSS pins), a
         prefix-sum index locates the visible window, and only that slice is
         mounted as React elements. */
      const changesScrollRef = useRef(null)
      const changesViewport = useViewportBox(changesScrollRef)
      const changeMarquee = useRubberBand({
        scrollRef: changesScrollRef,
        drawRef: changesHostRef,
        keysAt: (low, high) => collapsed === true ? EMPTY_SELECTION : marqueeKeysAtOffsets(changeItemsRef.current, changeOffsetsRef.current, low, high, (row) => row.kind === 'row' && row.group !== 'ignored' ? row.key : null),
        onPick: (keys) => setSelection((previous) => selectionSetOf(previous, keys)),
      })
      const projectionRef = useRef(null)
      const changeProjection = useMemo(() => {
        const next = projectChangeFiles(projectionRef.current, changes)
        projectionRef.current = next
        return next
      }, [changes])
      const structureRef = useRef(null)
      const changeStructure = useMemo(() => {
        const next = buildChangeStructure(structureRef.current, changeProjection.groups, groupBy, sortKey)
        structureRef.current = next
        return next
      }, [changeProjection.groups, groupBy, sortKey])
      const expanded = useMemo(() => expandChangeRows(changeStructure, foldedDirs), [changeStructure, foldedDirs])
      const changeItems = expanded.rows
      const changeOffsets = useMemo(() => changeRowOffsets(changeItems), [changeItems])
      const renderChangeItem = (row) => {
        if (row.kind === 'row') return entryRow(row)
        if (row.kind === 'group') return E('div', { className: 'board-group-head board-group-head-' + row.group, 'data-group': row.group },
          E('span', { className: 'board-group-dot board-group-dot-' + row.group, 'aria-hidden': 'true' }),
          E('span', null, fill(t('counts.' + row.group), { n: row.count })),
          row.group === 'staged' ? E('button', { type: 'button', className: 'board-link', onClick: props.onUnstageAll }, t('changes.unstageAll')) : null,
          row.group === 'unstaged' || row.group === 'untracked' ? E('button', { type: 'button', className: 'board-link', onClick: () => props.onStageAll(changes[row.group]) }, t('changes.stageAll')) : null)
        return E('button', {
          type: 'button', className: 'board-folder-head',
          style: row.dir === '' ? undefined : { paddingLeft: (4 + row.depth * 12) + 'px' },
          onClick: () => setFoldedDirs((previous) => Object.assign({}, previous, { [row.id]: previous[row.id] !== true })),
          onContextMenu: (event) => { event.preventDefault(); props.onFolderMenu(event, row.dir, row.group) },
        },
          E('span', { className: 'board-chevron' + (row.open ? ' board-chevron-open' : '') }, E(Icon, { name: 'chevron', size: 10 })),
          E('span', { className: 'board-row-icon board-tone-accent' }, E(Icon, { name: 'folder', size: 10 })),
          E('span', { className: 'board-folder-name' }, row.label === null ? t('changes.rootDir') : row.label),
          E('span', { className: 'board-count' }, String(row.count)))
      }
      /* Render-phase mirrors: the drag-select and Shift-range logic read these
         through refs, so their callbacks keep stable identities (invariant 12:
         a dep array is evaluated during render — no forward references). */
      changeItemsRef.current = changeItems
      changeOffsetsRef.current = changeOffsets
      changeOrderRef.current = expanded.orderedKeys
      /* Virtual window, VSCode-style (ListView.getVisibleRange): both ends are
         pixel→index conversions over the same prefix-sum array, so no "row
         count" ever enters the math (issue #12 — the old winLimit computed a
         row count while the loop accumulated pixels, stalling at 2 entries). */
      const winFirst = Math.max(0, windowStart(changeOffsets, changesViewport.scrollTop) - WINDOW_OVERSCAN)
      const winLast = Math.min(changeItems.length, windowStart(changeOffsets, changesViewport.scrollTop + changesViewport.viewH) + 1 + WINDOW_OVERSCAN)
      const visibleItems = changeItems.slice(winFirst, winLast)
      const aiConfirmDialog = aiAsk !== true ? null : E(ConfirmDialog, {
        t: t,
        title: t('changes.aiOverwriteTitle'),
        text: t('changes.aiOverwriteText'),
        okLabel: t('confirm.ok'),
        cancelLabel: t('confirm.cancel'),
        onConfirm: () => { void aiRun() },
        onCancel: () => setAiAsk(false),
      })
      /* Issue #36: the failure note must also say WHICH route failed when the
         settings card pinned one, and offer the one-click way back to the
         session route the capsule above writes. Both branches share this row
         so the narrow column is not silent about failures any more. */
      const aiFixedNote = aiFixed === null ? null : E('span', null, fill(t('changes.aiFixed'), { model: aiFixed }))
      const aiFollowButton = aiFixed === null ? null : E('button', {
        type: 'button', className: 'board-link board-commit-ai-follow', 'data-ai-follow': '',
        onClick: () => { aiFollowSession() },
      }, t('changes.aiFollow'))
      const aiNoticeRow = aiNote === null && aiFixedNote === null ? null : E('div', {
        className: 'board-commit-ai-note', 'data-ai-note': '',
      }, aiNote === null ? null : E('span', null, aiNote), aiFixedNote, aiFollowButton)
      const composer = props.compact === true
        ? E('div', { className: 'board-commit-box board-commit-box-compact' },
            E('input', {
              className: 'board-input board-input-compact', value: message, spellCheck: false,
              placeholder: t('changes.commitPlaceholder'),
              title: t('changes.commitPlaceholder'),
              onChange: (event) => setMessage(event.target.value),
              onKeyDown: (event) => {
                if (event.isComposing === true) return
                if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void submit(false) }
              },
            }),
            E('button', {
              type: 'button', className: 'board-btn board-btn-small board-btn-ai',
              disabled: aiBusy === true || props.busy === true,
              title: t('changes.aiQuota'),
              onClick: () => { void aiRun() },
            }, aiBusy === true ? t('changes.aiBusy') : t('changes.aiWrite')),
            E('label', { className: 'board-check' },
              E('input', { type: 'checkbox', checked: aiLang.zh, onChange: (event) => toggleAiLang('zh', event.target.checked) }),
              E('span', null, t('changes.aiLangZh'))),
            E('label', { className: 'board-check' },
              E('input', { type: 'checkbox', checked: aiLang.en, onChange: (event) => toggleAiLang('en', event.target.checked) }),
              E('span', null, t('changes.aiLangEn'))),
            E(ModelRoutePicker, { sessionId: props.sessionId, t: t, ctx: props.ctx }),
            E('button', {
              type: 'button', className: 'board-btn board-btn-primary board-btn-small',
              disabled: commitDisabled,
              title: commitHint,
              onClick: () => { void submit(false) },
            }, commitLabel),
            E('button', {
              type: 'button', className: 'board-btn board-btn-small board-commit-more-toggle',
              title: t('changes.amend') + ' / ' + t('changes.commitAndPush'),
              'aria-label': t('changes.amend') + ' / ' + t('changes.commitAndPush'),
              'aria-expanded': compactMore === true ? 'true' : 'false',
              'data-action': 'commit-more',
              disabled: props.busy === true,
              onClick: () => setCompactMore((value) => !value),
            }, E(Icon, { name: 'more', size: 14 })),
            compactMore === true ? E('div', { className: 'board-commit-compact-extra' },
              E('label', { className: 'board-check' },
                E('input', { type: 'checkbox', checked: amend, onChange: (event) => setAmend(event.target.checked) }),
                E('span', null, t('changes.amend'))),
              E('button', {
                type: 'button', className: 'board-btn board-btn-small',
                disabled: commitDisabled,
                title: commitHint,
                onClick: () => { setCompactMore(false); void submit(true) },
              }, t('changes.commitAndPush'))) : null,
            aiNoticeRow)
        : E('div', { className: 'board-commit-box' },
            E('textarea', {
              className: 'board-textarea', value: message, spellCheck: false,
              placeholder: t('changes.commitPlaceholder'),
              title: t('changes.commitPlaceholder'),
              onChange: (event) => setMessage(event.target.value),
              onKeyDown: (event) => {
                if (event.isComposing === true) return
                if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void submit(false) }
              },
            }),
            E('div', { className: 'board-commit-ai' },
              E('button', {
                type: 'button', className: 'board-btn board-btn-small board-btn-ai',
                disabled: aiBusy === true || props.busy === true,
                title: t('changes.aiQuota'),
                onClick: () => { void aiRun() },
              }, aiBusy === true ? t('changes.aiBusy') : t('changes.aiWrite')),
              E('label', { className: 'board-check' },
                E('input', { type: 'checkbox', checked: aiLang.zh, onChange: (event) => toggleAiLang('zh', event.target.checked) }),
                E('span', null, t('changes.aiLangZh'))),
              E('label', { className: 'board-check' },
                E('input', { type: 'checkbox', checked: aiLang.en, onChange: (event) => toggleAiLang('en', event.target.checked) }),
                E('span', null, t('changes.aiLangEn'))),
              E(ModelRoutePicker, { sessionId: props.sessionId, t: t, ctx: props.ctx }),
              aiUndo === null ? null : E('button', {
                type: 'button', className: 'board-link',
                onClick: () => { setMessage(aiUndo); setAiUndo(null); setAiNote(null) },
              }, t('changes.aiUndo'))),
            aiNoticeRow,
            E('div', { className: 'board-commit-actions' },
              E('label', { className: 'board-check' },
                E('input', { type: 'checkbox', checked: amend, onChange: (event) => setAmend(event.target.checked) }),
                E('span', null, t('changes.amend'))),
              E('button', {
                type: 'button', className: 'board-btn',
                disabled: changes === null || changes === undefined || ((changes.unstaged ? changes.unstaged.length : 0) + (changes.untracked ? changes.untracked.length : 0)) === 0 || props.busy === true,
                onClick: () => { if (props.onStageAll !== undefined && changes !== null && changes !== undefined) props.onStageAll((changes.unstaged || []).concat(changes.untracked || [])) },
              }, t('changes.stageAll')),
              E('button', {
                type: 'button', className: 'board-btn board-btn-primary',
                disabled: commitDisabled,
                title: commitHint,
                onClick: () => { void submit(false) },
              }, commitLabel),
              E('button', {
                type: 'button', className: 'board-btn',
                disabled: commitDisabled,
                title: commitHint,
                onClick: () => { void submit(true) },
              }, t('changes.commitAndPush'))))
      // Folding hides the FILE LIST only. The commit box is the panel's primary
      // action and used to vanish together with the list, leaving an empty pane
      // with no way to commit anything (reported on v0.3.5).
      /* One folding arrow + two sibling tabs. The old header repeated "变更"
         (toggle label + segmented control) and kept the changes title above
         the checkpoint list; now the active tab IS the pane title, and the ⋯
         menu only exists while the changes tab is active. */
      const isCheckpointsMode = props.changesMode === 'checkpoints'
      const checkpointsCount = typeof props.checkpointsCount === 'number' ? props.checkpointsCount : 0
      const foldToggle = E('button', {
        type: 'button', className: 'board-section-toggle board-changes-fold',
        'aria-expanded': collapsed ? 'false' : 'true',
        title: t('changes.title'), 'aria-label': t('changes.title'),
        onClick: () => setCollapsed((value) => !value),
      }, E('span', { className: 'board-chevron' + (collapsed ? '' : ' board-chevron-open') }, E(Icon, { name: 'chevron', size: 12 })))
      const modeTabs = props.onChangesMode === undefined ? null : E('div', { className: 'board-seg board-cp-seg board-changes-tabs', role: 'tablist' },
        E('button', {
          type: 'button', role: 'tab',
          className: 'board-seg-item',
          'data-active': isCheckpointsMode ? 'false' : 'true',
          'aria-selected': isCheckpointsMode ? 'false' : 'true',
          onClick: () => props.onChangesMode('changes'),
        }, fill(t('seg.changes'), { n: total })),
        E('button', {
          type: 'button', role: 'tab',
          className: 'board-seg-item',
          'data-active': isCheckpointsMode ? 'true' : 'false',
          'aria-selected': isCheckpointsMode ? 'true' : 'false',
          onClick: () => props.onChangesMode('checkpoints'),
        }, fill(t('checkpoints.tabCount'), { n: checkpointsCount })))
      const compactBar = props.hideHeader === true && modeTabs !== null ? E('div', { className: 'board-cp-compact-bar' }, foldToggle, modeTabs) : null
      const head = props.hideHeader === true ? null : E('div', { className: 'board-section-head board-changes-head' },
        foldToggle,
        modeTabs,
        E('span', { className: 'board-topbar-spacer' }),
        /* The four header toggles (group-by / expand / fold / ignored) moved
           INTO the ⋯ menu (v0.16.1, user request): one consistent entry point
           instead of five small buttons, same actions, same state. */
        isCheckpointsMode || props.onMoreMenu === undefined ? null : E('button', {
          type: 'button',
          className: 'board-icon-btn',
          title: t('toolbar.more'),
          'data-action': 'more',
          onClick: (event) => props.onMoreMenu(event),
        }, E(Icon, { name: 'more', size: 18 })))
      /* The selection action bar: visible only while a multi-select exists, so
         the mouse-only path (no right-click, no keyboard) keeps full power. */
      const selectionBar = isCheckpointsMode || selection.size === 0 ? null : E('div', { className: 'board-selection-bar', 'data-cordis-panel': '' },
        E('span', { className: 'board-selection-count' }, fill(t('selection.count'), { n: selection.size })),
        props.onBulkStage === undefined ? null : E('button', { type: 'button', className: 'board-link', onClick: () => props.onBulkStage() }, t('action.stage')),
        props.onBulkUnstage === undefined ? null : E('button', { type: 'button', className: 'board-link', onClick: () => props.onBulkUnstage() }, t('action.unstage')),
        props.onBulkDiscard === undefined ? null : E('button', { type: 'button', className: 'board-link board-link-danger', onClick: () => props.onBulkDiscard() }, t('action.discard')),
        props.onCopySelection === undefined ? null : E('button', { type: 'button', className: 'board-link', onClick: () => props.onCopySelection() }, t('selection.copyPaths')),
        E('button', { type: 'button', className: 'board-link', onClick: () => { setSelection((previous) => selectionSetOf(previous, EMPTY_SELECTION)) } }, t('selection.clear')))
      if (isCheckpointsMode) {
        return E('div', { className: 'board-changes', ref: changesHostRef },
          head,
          compactBar,
          E('div', { className: 'board-changes-body' },
            collapsed ? null : props.checkpointsBody))
      }
      return E('div', { className: 'board-changes', ref: changesHostRef },
        aiConfirmDialog,
        head,
        compactBar,
        E('div', { className: 'board-changes-body' },
          E('div', {
            className: 'board-changes-list', ref: changesScrollRef,
            /* Focusable list: the keyboard shortcuts (Ctrl+C / Del / Ctrl+A /
               Esc) land on whichever list currently holds focus. */
            tabIndex: 0,
            onKeyDown: props.onKeyDown,
            onPointerDownCapture: (event) => {
              if (isTypingTarget(event.target) === false) event.currentTarget.focus({ preventScroll: true })
            },
            onPointerDown: changeMarquee.onPointerDown,
            onClickCapture: (event) => {
              if (changeMarquee.swallowRef.current === true) { event.preventDefault(); event.stopPropagation(); return }
              /* Blank clicks report ownership even when this list is empty. */
              const target = event.target
              if (target instanceof Element && target.closest('.board-row,.board-group-head,button,input,textarea,select,a') === null) {
                setSelection((previous) => selectionSetOf(previous, EMPTY_SELECTION))
              }
            },
          },
            collapsed ? null : [
              /* Issue #33: an empty list means two very different things and
                 the panel used to say the wrong one. Until the first summary
                 arrives there is nothing to describe — that is a load, not a
                 clean tree (a cold index over a huge repository can take a
                 while, and 'no pending changes' read as a hang). */
              total === 0 && ignored.length === 0 ? E('div', { className: 'board-empty', key: 'empty' }, summary === null ? t('status.loading') : t('changes.empty')) : null,
              /* Windowed slice: spacers above/below stand in for the unmounted
                 rows (fixed heights, see ITEM_HEIGHTS). */
              winFirst > 0 ? E('div', { key: 'pad-top', style: { height: String(changeOffsets[winFirst]) + 'px' } }) : null,
              visibleItems.map((item) => E(Fragment, { key: item.key }, renderChangeItem(item))),
              winLast < changeItems.length ? E('div', { key: 'pad-bottom', style: { height: String(changeOffsets[changeItems.length] - changeOffsets[winLast]) + 'px' } }) : null,
            ]),
          /* In-flow BETWEEN the list and the composer: a first selection
             shrinks the viewport bottom edge without moving the list content
             (scrollTop untouched), so the v0.18.3 dblclick precision holds —
             and nothing on the list (group head, rows) is ever covered. */
          selectionBar,
          composer),
        E(MarqueeBox, { box: changeMarquee.box }))
    }

    /* ============================== history ============================== */

    const DAY_MS = 86400000

    /** Branches the panel treats as high risk: deleting one needs a typed confirm. */
    function isProtectedBranch(name) {
      return name === 'main' || name === 'master' || name === 'trunk'
    }

    /* A ref decoration as git prints it in %D, split into a display name and the
       kind that drives its badge colour. */
    function refInfo(raw) {
      const value = String(raw)
      if (value.indexOf('HEAD -> ') === 0) return { name: value.slice(8), kind: 'head' }
      if (value === 'HEAD') return { name: 'HEAD', kind: 'head' }
      if (value.indexOf('tag: ') === 0) return { name: value.slice(5), kind: 'tag' }
      return { name: value, kind: value.indexOf('/') >= 0 ? 'remote' : 'local' }
    }

    /* Display form of a decoration: a HEAD decoration names the branch it points
       at, so the badge says "HEAD → main" — where HEAD sits must be readable at
       a glance (GitLens-style), not only inferable from the hollow dot. */
    function refLabel(decoration) {
      if (decoration.kind !== 'head') return decoration.name
      return decoration.name === 'HEAD' ? 'HEAD' : 'HEAD → ' + decoration.name
    }

    /* ---- list windowing (issue #11 follow-up: hundreds of rows stay smooth) ----
       Both long lists (history rows, change rows) render only what the viewport
       can see plus an overscan skirt; spacer divs keep the scrollbar honest.
       Row heights are FIXED constants — the CSS pins each row kind to an exact
       height, so a prefix-sum index plus binary search locates the first
       visible item without measuring. */
    const HISTORY_ROW_H = 28 /* .board-commit: border-box height 28 */
    const ITEM_HEIGHTS = { group: 22, folder: 22, row: 24 }
    const WINDOW_OVERSCAN = 6

    /* Tracks a scroll container's scrollTop (rAF-throttled) and clientHeight
       (ResizeObserver). SSR-safe: the effect never runs on the server. */
    function useViewportBox(scrollRef) {
      const [scrollTop, setScrollTop] = useState(0)
      const [viewH, setViewH] = useState(360)
      useEffect(() => {
        const el = scrollRef.current
        if (el === null || typeof ResizeObserver !== 'function') return undefined
        const observer = new ResizeObserver(() => setViewH(el.clientHeight))
        observer.observe(el)
        setViewH(el.clientHeight)
        let frame = 0
        const onScroll = () => {
          if (frame !== 0) return
          frame = requestAnimationFrame(() => { frame = 0; setScrollTop(el.scrollTop) })
        }
        el.addEventListener('scroll', onScroll, { passive: true })
        return () => {
          observer.disconnect()
          el.removeEventListener('scroll', onScroll)
          if (frame !== 0) cancelAnimationFrame(frame)
        }
      }, [scrollRef])
      return { scrollTop: scrollTop, viewH: viewH }
    }

    /* ---- rubber-band (marquee) selection, shared by all three lists ----
       One hook, three wiring sites (changes, history, branch tree). The
       contract: `scrollRef` is the scrolling container the SELECTION math
       runs against, `drawRef` is the element the marquee box is PAINTED in
       (its own rect — v0.18.x painted from the scroll container's rect while
       the box lived inside the list wrapper, so the toolbar height above the
       list shifted every box visually upward; reported v0.19.2), `rectsOf`
       returns {key,top,bottom} rows in scroll-content coordinates (exact
       prefix-sums for the windowed lists, a live DOM measure for the
       variable-height tree), and `onPick` receives the intersecting keys.
       A 4px threshold keeps plain clicks clicky; pointerdown is preventDefault-ed
       so drags never start a native text selection; edge auto-scroll and the
       rAF-throttled sync carry over unchanged from v0.18.x. */
    function sameSelectionSet(previous, next) {
      if (previous === next) return true
      if (previous.size !== next.size) return false
      for (const key of next) if (previous.has(key) === false) return false
      return true
    }

    function selectionSetOf(previous, keys) {
      const next = keys instanceof Set ? keys : new Set(keys)
      return sameSelectionSet(previous, next) === true ? previous : next
    }

    /* Prefix offsets are ordered vertically. The binary search excludes
       bottom === low; the scan excludes top === high. */
    function marqueeKeysAtOffsets(rows, offsets, low, high, keyOf) {
      const keys = new Set()
      if (high <= low || rows.length === 0) return keys
      let start = 0
      let end = rows.length
      while (start < end) {
        const mid = (start + end) >> 1
        if (offsets[mid + 1] <= low) start = mid + 1
        else end = mid
      }
      for (let index = start; index < rows.length && offsets[index] < high; index += 1) {
        const key = keyOf === undefined ? rows[index].key : keyOf(rows[index])
        if (offsets[index + 1] > low && key !== null && key !== undefined) keys.add(key)
      }
      return keys
    }

    function useRubberBand(options) {
      const [box, setBox] = useState(null)
      const stateRef = useRef(null)
      const frameRef = useRef(0)
      const swallowRef = useRef(false)
      const optionsRef = useRef(options)
      optionsRef.current = options
      const sync = () => {
        const opts = optionsRef.current
        const state = stateRef.current
        const host = opts.scrollRef.current
        const draw = opts.drawRef.current
        if (state === null || host === null || draw === null) return
        const hostRect = host.getBoundingClientRect()
        const drawRect = draw.getBoundingClientRect()
        const y0 = state.startY - hostRect.top + state.scrollY0
        const y1 = state.clientY - hostRect.top + host.scrollTop
        const low = Math.min(y0, y1)
        const high = Math.max(y0, y1)
        const keys = opts.keysAt === undefined
          ? new Set(opts.rectsOf().filter((rect) => rect.top < high && rect.bottom > low).map((rect) => rect.key))
          : opts.keysAt(low, high)
        if (state.keys === null || !sameSelectionSet(state.keys, keys)) {
          state.keys = keys
          opts.onPick(keys)
        }
        setBox({
          x: Math.min(state.startX, state.clientX) - drawRect.left,
          y: Math.min(state.startY, state.clientY) - drawRect.top,
          w: Math.abs(state.clientX - state.startX),
          h: Math.abs(state.clientY - state.startY),
        })
        /* Auto-scroll when the pointer rides an edge; keep the loop alive while
           it does so the selection follows the content streaming past. */
        const EDGE = 28
        let speed = 0
        if (state.clientY - hostRect.top < EDGE) speed = -Math.ceil((EDGE - (state.clientY - hostRect.top)) / 3)
        else if (hostRect.bottom - state.clientY < EDGE) speed = Math.ceil((EDGE - (hostRect.bottom - state.clientY)) / 3)
        if (speed !== 0) {
          host.scrollTop += speed * 2
          cancelAnimationFrame(frameRef.current)
          frameRef.current = requestAnimationFrame(sync)
        }
      }
      const schedule = () => {
        cancelAnimationFrame(frameRef.current)
        frameRef.current = requestAnimationFrame(sync)
      }
      useEffect(() => () => cancelAnimationFrame(frameRef.current), [])
      const onPointerDown = (event) => {
        if (event.button !== 0) return
        const opts = optionsRef.current
        const host = opts.scrollRef.current
        if (host === null) return
        if (event.target instanceof Element && event.target.closest('button, input, textarea, select, a') !== null) return
        // Keep the browser from starting a text selection under the drag (the
        // history/tree lists dragged out blue text before); the real clicks
        // still fire — only the selection machinery is suppressed.
        event.preventDefault()
        stateRef.current = {
          startX: event.clientX,
          startY: event.clientY,
          scrollY0: host.scrollTop,
          clientX: event.clientX,
          clientY: event.clientY,
          active: false, keys: null,
        }
        const onMove = (moveEvent) => {
          const state = stateRef.current
          if (state === null) return
          state.clientX = moveEvent.clientX
          state.clientY = moveEvent.clientY
          if (state.active === false && Math.abs(moveEvent.clientX - state.startX) < 4 && Math.abs(moveEvent.clientY - state.startY) < 4) return
          state.active = true
          swallowRef.current = true
          schedule()
        }
        const onUp = () => {
          window.removeEventListener('pointermove', onMove)
          window.removeEventListener('pointerup', onUp)
          cancelAnimationFrame(frameRef.current)
          const wasActive = stateRef.current !== null && stateRef.current.active === true
          stateRef.current = null
          setBox(null)
          // The drag's pointerup is followed by a synthetic click on whatever
          // row is under it — swallow exactly that one click.
          if (wasActive === true) setTimeout(() => { swallowRef.current = false }, 0)
        }
        window.addEventListener('pointermove', onMove)
        window.addEventListener('pointerup', onUp)
      }
      return { box: box, onPointerDown: onPointerDown, swallowRef: swallowRef }
    }

    /* The marquee box itself: a viewport-anchored absolute div inside the
       draw host (invariant 13: never position:fixed inside the workbench's
       contain:layout). */
    function MarqueeBox(props) {
      if (props.box === null) return null
      return E('div', {
        className: 'board-marquee',
        style: { left: props.box.x + 'px', top: props.box.y + 'px', width: props.box.w + 'px', height: props.box.h + 'px' },
      })
    }

    /* First index whose cumulative offset exceeds `at` (binary search over the
       prefix-sum array; offsets.length === items.length + 1). */
    function windowStart(offsets, at) {
      let low = 0
      let high = offsets.length - 1
      while (low < high) {
        const mid = (low + high) >> 1
        if (offsets[mid] <= at) low = mid + 1
        else high = mid
      }
      return Math.max(0, low - 1)
    }

    /* One history row, memoised on its data (commit + graph row + selection):
       filter keystrokes re-render the list shell without touching unchanged
       rows, and the +N overflow badge opens the hidden refs in a menu instead
       of hiding them behind a bare count. */
    const REF_ICONS = { head: 'star', local: 'branch', remote: 'fetch', tag: 'tag' }
    const REF_TONES = { head: 'success', local: 'accent', remote: 'violet', tag: 'warn' }
    const CommitRow = memo(function CommitRow(props) {
      const commit = props.commit
      const decorations = (Array.isArray(commit.refs) ? commit.refs : []).map(refInfo)
      /* Remote folding (GitLens-style dedupe): a remote whose short name
         (origin/main → main) matches a LOCAL or HEAD badge on the same commit
         stops taking a badge of its own — the local badge's title gains a
         "⇅ origin/main" line and the overflow menu still lists it. Nothing is
         lost, the row just stops saying "main" and "origin/main" twice. */
      const localNames = new Set(decorations.filter((d) => d.kind === 'local' || d.kind === 'head').map((d) => d.name))
      const foldedBy = new Map()
      const kept = []
      for (const decoration of decorations) {
        if (decoration.kind === 'remote') {
          const slash = decoration.name.indexOf('/')
          const short = slash >= 0 ? decoration.name.slice(slash + 1) : decoration.name
          if (localNames.has(short) === true) {
            if (foldedBy.has(short) === false) foldedBy.set(short, [])
            foldedBy.get(short).push(decoration.name)
            continue
          }
        }
        kept.push(decoration)
      }
      const folded = []
      for (const list of foldedBy.values()) folded.push(...list)
      const shown = kept.slice(0, 3)
      const hidden = kept.length - shown.length
      const dateText = commitDateText(commit.date, props.dateFormat)
      const absoluteDate = props.dateFormat === 'absolute'
      const dateTitle = dateText === ''
        ? undefined
        : (absoluteDate
            ? [shortDate(commit.date), relativeTime(commit.date)].filter((part) => part !== '').join(' · ')
            : shortDate(commit.date))
      const badgeTitle = (decoration) => {
        const label = refLabel(decoration)
        if (decoration.kind !== 'local' && decoration.kind !== 'head') return label
        const folds = foldedBy.get(decoration.name)
        return folds === undefined ? label : label + '\n⇅ ' + folds.join(', ')
      }
      return E('div', {
        /* data-lane feeds the hover highlight: the scroll container copies the
           hovered row's lane into data-hover-lane, and generated CSS dims every
           graph stroke whose data-lane differs — zero React re-renders. */
        'data-lane': String(props.row.lane),
        className: 'board-commit' + (props.selected === true ? ' board-commit-selected' : ''),
        /* Modifier handling lives in HistoryList (it owns the rendered row
           order the Shift-range walks); a plain click only selects and the
           DOUBLE-click opens the detail (v0.18.3, same model as the tree). */
        onClick: (event) => props.onRowClick(event, commit),
        onDoubleClick: () => props.onOpenDetail(commit),
        onContextMenu: (event) => { event.preventDefault(); props.onMenu(event, commit) },
      },
        E('span', {
          className: 'board-commit-date',
          'data-format': absoluteDate ? 'absolute' : 'relative',
          /* The column shows one form and the tooltip carries the other, so the
             absolute reading never loses the "how long ago" it replaced. An
             unreadable timestamp keeps the cell empty and gets no tooltip. */
          title: dateTitle,
        }, dateText),
        E('span', { className: 'board-commit-author', title: commit.author }, commit.author),
        E(GraphCell, { row: props.row, height: 26 }),
        shown.map((decoration, index) => E('span', {
          key: decoration.kind + ':' + decoration.name + ':' + index,
          className: 'board-ref board-ref-' + decoration.kind,
          title: badgeTitle(decoration),
        }, refLabel(decoration))),
        hidden > 0 || folded.length > 0 ? E('span', {
          className: 'board-ref board-ref-more',
          title: kept.slice(3).map(refLabel).concat(folded.map((name) => '⇅ ' + name)).join('\n'),
          onClick: (event) => {
            event.stopPropagation()
            if (props.openMenuAt === undefined) return
            const entries = kept.slice(3).map((decoration, at) => ({
              id: 'ref:' + at,
              icon: REF_ICONS[decoration.kind] === undefined ? 'branch' : REF_ICONS[decoration.kind],
              tone: REF_TONES[decoration.kind] === undefined ? 'secondary' : REF_TONES[decoration.kind],
              label: refLabel(decoration),
              run: () => { copyText(refLabel(decoration)) },
            })).concat(folded.map((name, at) => ({
              id: 'fold:' + at,
              icon: 'fetch', tone: 'violet',
              label: '⇅ ' + name,
              run: () => { copyText(name) },
            })))
            props.openMenuAt(event, entries)
          },
        }, '+' + String(hidden + folded.length)) : null,
        E('span', { className: 'board-commit-subject', title: commit.subject }, commit.subject),
        E('span', { className: 'board-commit-fill' }))
    }, (prev, next) => prev.commit === next.commit && prev.row === next.row && prev.selected === next.selected && prev.t === next.t)

    function sinceThreshold(key) {
      if (key === 'today') { const start = new Date(); start.setHours(0, 0, 0, 0); return start.getTime() }
      if (key === 'week') return Date.now() - 7 * DAY_MS
      if (key === 'month') return Date.now() - 30 * DAY_MS
      if (key === 'year') return new Date(new Date().getFullYear(), 0, 1).getTime()
      return 0
    }

    /* The author filter pins "me (name)" to the top (v0.19.3). The identity
       is resolved once per repo root and kept for the panel lifetime — git
       identities don't churn within a session — so re-opening the Git tab or
       hopping sessions never re-runs `git config`. */
    const gitMeCache = new Map()

    function HistoryList(props) {
      const t = props.t
      const commits = props.commits
      /* Issue #33: the first page of the log may still be on its way. Without
         this flag an empty array reads as an empty repository, so a cold load
         over a big workspace claims the project has no commits at all. */
      const commitsLoaded = props.commitsLoaded === true
      const historyScrollRef = useRef(null)
      const [me, setMe] = useState(() => (props.base !== undefined && gitMeCache.has(props.base.repoRoot) === true ? gitMeCache.get(props.base.repoRoot) : null))
      useEffect(() => {
        const base = props.base
        if (base === undefined || base.repoRoot === undefined) return
        if (gitMeCache.has(base.repoRoot) === true) { setMe(gitMeCache.get(base.repoRoot)); return }
        let alive = true
        props.request('me', Object.assign({}, base)).then((data) => {
          const who = data !== null && typeof data === 'object' && typeof data.name === 'string' && data.name !== ''
            ? { name: data.name, email: typeof data.email === 'string' ? data.email : '' }
            : null
          gitMeCache.delete(base.repoRoot)
          gitMeCache.set(base.repoRoot, who)
          while (gitMeCache.size > 64) gitMeCache.delete(gitMeCache.keys().next().value)
          if (alive === true) setMe(who)
        }).catch((error) => { void error })
        return () => { alive = false }
      }, [props.base])
      const viewport = useViewportBox(historyScrollRef)
      /* v0.19.3: the commit log rubber-bands exactly like the changes list —
         same hook, same gestures. Fixed HISTORY_ROW_H rows make the rects a
         pure index map, so even a windowed (mostly unmounted) list drags
         perfectly; picks land in the SAME pickedHashes set the Shift/Ctrl
         clicks and the commit context menu already share. */
      const historyHostRef = useRef(null)
      const historyMarquee = useRubberBand({
        scrollRef: historyScrollRef,
        drawRef: historyHostRef,
        rectsOf: () => rows.map((row, index) => ({ key: row.commit.hash, top: index * HISTORY_ROW_H, bottom: (index + 1) * HISTORY_ROW_H })),
        onPick: (keys) => { if (props.onPicksChange !== undefined) props.onPicksChange(new Set(keys)) },
      })
      const pickAnchor = useRef(null)
      const [text, setText] = useState('')
      const [author, setAuthor] = useState('')
      const [refName, setRefName] = useState('')
      const [since, setSince] = useState('')
      const [order, setOrder] = useState('desc')
      /* Advanced filters stay behind a funnel toggle, the way desktop Git
         clients (GitHub Desktop, Fork, Sourcetree) keep history toolbars to
         search + sort at rest. The open drawer is in flow, so it never covers
         commit rows or depends on an opaque popover surface. */
      const [filtersOpen, setFiltersOpen] = useState(false)
      const [pathDraft, setPathDraft] = useState(props.pathFilter === undefined ? '' : props.pathFilter)

      useEffect(() => { setPathDraft(props.pathFilter === undefined ? '' : props.pathFilter) }, [props.pathFilter])

      const authors = useMemo(() => {
        const found = []
        for (const commit of commits) {
          if (typeof commit.author === 'string' && commit.author !== '' && found.indexOf(commit.author) < 0) found.push(commit.author)
        }
        return found.sort()
      }, [commits])

      const refOptions = useMemo(() => {
        const found = []
        for (const commit of commits) {
          const list = Array.isArray(commit.refs) ? commit.refs : []
          for (const entry of list) {
            const info = refInfo(entry)
            if (info.kind !== 'head' && found.indexOf(info.name) < 0) found.push(info.name)
          }
        }
        return found.sort()
      }, [commits])

      /* Scope options come from the BRANCH LIST, not from the refs carried by
         the loaded commits: the whole point of a scope switch is to reach a
         branch whose commits are not in the current page yet (issue #25). */
      const scopeBranches = useMemo(() => {
        const found = []
        const data = props.branches
        if (data === null || typeof data !== 'object') return found
        for (const group of [data.local, data.remote]) {
          if (Array.isArray(group) === false) continue
          for (const entry of group) {
            const name = entry !== null && typeof entry === 'object' ? entry.name : ''
            if (typeof name === 'string' && name !== '' && found.indexOf(name) < 0) found.push(name)
          }
        }
        return found.sort()
      }, [props.branches])

      const filtered = useMemo(() => {
        const needle = text.trim().toLowerCase()
        const threshold = sinceThreshold(since)
        const kept = commits.filter((commit) => {
          if (needle !== '') {
            const hit = String(commit.subject).toLowerCase().indexOf(needle) >= 0 ||
              String(commit.hash).toLowerCase().indexOf(needle) === 0 ||
              String(commit.author).toLowerCase().indexOf(needle) >= 0
            if (hit === false) return false
          }
          if (author !== '' && commit.author !== author) return false
          if (refName !== '') {
            const list = (Array.isArray(commit.refs) ? commit.refs : []).map((entry) => refInfo(entry).name)
            if (list.indexOf(refName) < 0) return false
          }
          if (threshold > 0) {
            const at = Date.parse(commit.date)
            if (Number.isFinite(at) && at < threshold) return false
          }
          return true
        })
        return order === 'asc' ? kept.slice().reverse() : kept
      }, [commits, text, author, refName, since, order])

      const rows = useMemo(() => buildRows(filtered), [filtered])

      /* Weibo-style infinite scroll (v0.19.3): descending lists auto-load when
         the user scrolls near the bottom edge, ascending ones near the top
         edge — wheel and scrollbar drags both surface as scroll events, no
         extra clicks. The button stays as the visible affordance. The guard
         keeps one request in flight; it resets when busy settles. */
      const infiniteGuardRef = useRef(false)
      const growAnchorRef = useRef(null)
      const mergeLocatedRef = useRef(false)
      const requestMore = () => {
        if (props.hasMore !== true || props.busy === true || infiniteGuardRef.current === true) return
        const host = historyScrollRef.current
        growAnchorRef.current = { length: rows.length, height: host === null ? 0 : host.scrollHeight }
        infiniteGuardRef.current = true
        props.onLoadMore()
      }
      /* The button itself is the trigger (weibo-style, v0.19.3): an
         IntersectionObserver on the load-more button fires wherever it sits —
         bottom while descending, top while ascending — covering wheel,
         scrollbar drags, first paint, and short pages alike. Re-created per
         page so a settled load re-evaluates: if the button is STILL visible
         (huge viewport / tiny page) the next page follows automatically. */
      const loadMoreRef = useRef(null)
      /* A scroll that lands on the button WHILE a guarded load is still in
         flight loses its one IO callback to the busy bail-out, and the
         observer is not re-created when that load finishes with the same
         page size (mount refresh). Re-check the button's geometry when busy
         settles: still within the rootMargin window → continue loading. */
      useEffect(() => {
        if (props.busy !== false) return
        infiniteGuardRef.current = false
        const node = loadMoreRef.current
        const root = historyScrollRef.current
        if (node === null || root === null || props.hasMore !== true) return
        const rect = node.getBoundingClientRect()
        const box = root.getBoundingClientRect()
        if (rect.bottom >= box.top - 240 && rect.top <= box.bottom + 240) requestMore()
      }, [props.busy])
      useEffect(() => {
        const node = loadMoreRef.current
        const root = historyScrollRef.current
        if (node === null || root === null || props.hasMore !== true) return
        let frame = 0
        const io = new IntersectionObserver((entries) => {
          if (entries.some((entry) => entry.isIntersecting === true) === false) return
          if (frame === 0) {
            frame = requestAnimationFrame(() => { frame = 0; requestMore() })
          }
        }, { root: root, rootMargin: '240px 0px' })
        io.observe(node)
        return () => { if (frame !== 0) cancelAnimationFrame(frame); io.disconnect() }
      }, [props.hasMore, order, rows.length])
      /* Ascending growth inserts rows above the viewport: re-anchor by the
         height delta so the rows the user was reading stay put. */
      useEffect(() => {
        const anchor = growAnchorRef.current
        if (anchor === null || rows.length <= anchor.length) return
        growAnchorRef.current = null
        const host = historyScrollRef.current
        if (order !== 'asc' || host === null) return
        host.scrollTop = host.scrollTop + (host.scrollHeight - anchor.height)
      }, [rows.length, order])
      /* v0.19.3 IDEA-style merge memory: when a browsed branch has a merge
         relationship with the PREVIOUSLY browsed one, its list opens scrolled
         to that merge commit ('merge-point' resolved it) — the "2 was merged
         here" moment is on screen immediately, while 1's newer commits stay
         one wheel-scroll away. Fires only on anchor CHANGE; null = no
         relationship (or first hop), leave the top alone. */
      useEffect(() => {
        const anchor = props.mergeAnchor
        if (anchor === undefined || anchor === null) { mergeLocatedRef.current = false; return }
        const index = rows.findIndex((row) => row.commit.hash === anchor)
        if (index < 0) {
          /* The merge point can sit below the first page on a long branch
             (real repos easily outrun LIMIT). Keep auto-loading — the same
             weibo path as the edge trigger — until it surfaces or the log
             is exhausted; one location per anchor, so later 'load more'
             never yanks the view back. */
          if (mergeLocatedRef.current === false && props.hasMore === true && props.busy !== true) requestMore()
          return
        }
        if (mergeLocatedRef.current === true) return
        mergeLocatedRef.current = true
        const host = historyScrollRef.current
        if (host !== null) host.scrollTop = Math.max(0, index * HISTORY_ROW_H - 8)
      }, [props.mergeAnchor, rows.length, props.busy])
      /* Multi-select gestures (issue #13): the rendered row order is what the
         Shift-range walks, and the range is computed over the FILTERED rows —
         the same list the eye sees. A plain click only SELECTS (single-replace,
         like the branch tree); it must NOT open the detail view — that killed
         any multi-select mid-flight and is now the DOUBLE-click's job (user
         request, v0.18.3). The stale-callback risk is nil: rows change identity
         with the filters, and every row re-renders whenever its commit
         reference changes. */
      const handleRowClick = (event, commit) => {
        const pickedHashes = props.pickedHashes
        const setPicks = props.onPicksChange
        if (setPicks === undefined) { props.onSelect(commit); return }
        const ordered = rows.map((row) => row.commit.hash)
        const index = ordered.indexOf(commit.hash)
        /* Functional updates only — memoised CommitRows may hold a stale
           closure of this handler (their memo compares commit/row/selected),
           so the picked set is never read from it. */
        if (event.shiftKey === true) {
          /* Anchor falls back to the FIRST row (VS Code semantics): a Shift
             click on a fresh list must multi-select, not degrade to single. */
          const anchorHash = pickAnchor.current !== null ? pickAnchor.current : ordered[0]
          const from = ordered.indexOf(anchorHash)
          if (from >= 0 && index >= 0) {
            const low = Math.min(from, index)
            const high = Math.max(from, index)
            setPicks((previous) => {
              const next = new Set(previous)
              for (let at = low; at <= high; at += 1) next.add(ordered[at])
              return next
            })
            return
          }
        }
        if (isToggleModifier(event) === true) {
          pickAnchor.current = commit.hash
          setPicks((previous) => {
            const next = new Set(previous)
            if (next.has(commit.hash) === true) next.delete(commit.hash)
            else next.add(commit.hash)
            return next
          })
          return
        }
        pickAnchor.current = commit.hash
        /* Plain click only SELECTS (single-replace, the changes list's
           model): the detail view moved to DOUBLE-click. v0.18.3 updated the
           comment but left props.onSelect(commit) on this path, so single
           clicks kept yanking the pane away (user report) — the call is gone
           for real now; row highlight comes from the picked set, Enter is the
           keyboard twin of the double-click. */
        setPicks((previous) => previous.size === 1 && previous.has(commit.hash) === true ? previous : new Set([commit.hash]))
      }
      /* Ctrl+A selects the whole filtered list; everything else (Ctrl+C, Esc)
         belongs to the Panel-level handler that owns the picked set. */
      const onListKeyDown = (event) => {
        if (isTypingTarget(event.target) === true) return
        if (isToggleModifier(event) === true && (event.key === 'a' || event.key === 'A')) {
          event.preventDefault()
          if (props.onSelectAll !== undefined) props.onSelectAll(rows.map((row) => row.commit.hash))
          return
        }
        if (props.onKeyDown !== undefined) props.onKeyDown(event)
      }
      const scoped = props.scope !== undefined && props.scope !== '' && props.scope !== '*'
      const dirtyFilter = text !== '' || author !== '' || refName !== '' || since !== '' || scoped || (props.pathFilter !== undefined && props.pathFilter !== '')
      const applyPath = (value) => { if (props.onPathFilter !== undefined) props.onPathFilter(value) }
      const clearAll = () => {
        setText('')
        setAuthor('')
        setRefName('')
        setSince('')
        setPathDraft('')
        applyPath('')
        if (typeof props.onScopeChange === 'function') props.onScopeChange('')
      }

      /* Every filter opens the same in-panel menu; a checked row marks the active
        value, so the button never has to spell the whole list out. */
        const openFilterMenu = (event, options, currentValue, onPick) => {
          if (props.openMenuAt === undefined) return
          props.openMenuAt(event, options.map((option) => ({
            id: 'filter:' + String(option.value),
            icon: option.value === '' ? 'filter' : 'check',
            tone: option.value === '' ? 'secondary' : 'accent',
            label: option.label,
            active: option.value === currentValue,
            run: () => onPick(option.value),
          })))
        }
        const allOption = { value: '', label: t('filter.all') }
        /* One calm command row: search dominates, sort and filter are icon
           verbs. Scope, branch, user, date and path live in the expandable
           drawer below it; a tinted funnel and its count badge keep active
           narrowing visible while the drawer is closed. */
        const activeFilterCount = [scoped, refName !== '', author !== '', since !== '', props.pathFilter !== undefined && props.pathFilter !== ''].filter(Boolean).length
        const filterLabels = [t('history.scope'), t('filter.branch'), t('filter.user'), t('filter.date'), t('filter.path')]
        const filterTitle = filterLabels.join(' / ')
        const filterBar = props.hideSearch === true ? null : E(Fragment, null,
          E('div', { className: 'board-filters' },
            E('input', {
              className: 'board-input board-input-compact board-filter-text', value: text, spellCheck: false,
              placeholder: t('history.filter'),
              onChange: (event) => setText(event.target.value),
            }),
            E('button', {
              type: 'button', className: 'board-icon-btn board-icon-btn-small',
              title: order === 'desc' ? t('filter.sortDesc') : t('filter.sortAsc'),
              onClick: () => setOrder(order === 'desc' ? 'asc' : 'desc'),
            }, E(Icon, { name: order === 'desc' ? 'down' : 'up', size: 12 })),
            E('button', {
              type: 'button',
              className: 'board-icon-btn board-icon-btn-small board-filter-toggle' + (filtersOpen ? ' board-filter-toggle-open' : ''),
              title: filterTitle, 'aria-label': filterTitle,
              'aria-expanded': filtersOpen ? 'true' : 'false',
              'data-action': 'filters',
              onClick: () => setFiltersOpen((value) => !value),
            }, E(Icon, { name: 'filter', size: 13 }),
              activeFilterCount > 0 ? E('span', { className: 'board-filter-badge' }, String(activeFilterCount)) : null),
            dirtyFilter ? E('button', {
              type: 'button', className: 'board-icon-btn board-icon-btn-small', title: t('filter.clear'),
              onClick: clearAll,
            }, E(Icon, { name: 'close', size: 12 })) : null),
          filtersOpen === true ? E('div', { className: 'board-filter-panel', 'data-open': 'true' },
            E(FilterSelect, {
              label: t('history.scope'), value: props.scope === undefined ? '' : props.scope,
              hint: t('history.scope'),
              options: [
                { value: '', label: t('history.scopeCurrent') },
                { value: '*', label: t('history.scopeAll') },
              ].concat(scopeBranches.map((name) => ({ value: name, label: name }))),
              onOpenMenu: (event, options) => openFilterMenu(event, options, props.scope === undefined ? '' : props.scope, (value) => {
                if (props.onScopeChange !== undefined) props.onScopeChange(value)
              }),
            }),
            E(FilterSelect, {
              label: t('filter.branch'), value: refName, hint: t('filter.branch'),
              options: [allOption].concat(refOptions.map((name) => ({ value: name, label: name }))),
              onOpenMenu: (event, options) => openFilterMenu(event, options, refName, setRefName),
            }),
            E(FilterSelect, {
              label: t('filter.user'), value: author, hint: t('filter.user'),
              /* "Me" first (v0.19.3): resolved from git config and offered even
                 when this branch has no commits of mine — selecting it over an
                 empty list is the answer "I never committed here". */
              options: [allOption]
                .concat(me !== null && me.name !== '' ? [{ value: me.name, label: t('history.me') + ' (' + me.name + ')' }] : [])
                .concat(authors.map((name) => ({ value: name, label: name }))),
              onOpenMenu: (event, options) => openFilterMenu(event, options, author, setAuthor),
            }),
            E(FilterSelect, {
              label: t('filter.date'), value: since, hint: t('filter.date'),
              options: [allOption,
                { value: 'today', label: t('filter.today') },
                { value: 'week', label: t('filter.week') },
                { value: 'month', label: t('filter.month') },
                { value: 'year', label: t('filter.year') }],
              onOpenMenu: (event, options) => openFilterMenu(event, options, since, setSince),
            }),
            E('form', {
              className: 'board-filter-path',
              onSubmit: (event) => { event.preventDefault(); applyPath(pathDraft.trim()) },
            }, E('input', {
              className: 'board-input board-input-compact', value: pathDraft, spellCheck: false,
              placeholder: t('filter.pathPlaceholder'),
              onChange: (event) => setPathDraft(event.target.value),
            }))) : null)

      /* Windowed rendering: only the visible slice (± overscan) is mounted —
         "load more" into the hundreds still scrolls at frame rate. Spacers
         keep the scrollbar and the load-more button at honest positions. */
      const winStart = Math.max(0, Math.floor(viewport.scrollTop / HISTORY_ROW_H) - WINDOW_OVERSCAN)
      const winEnd = Math.min(rows.length, winStart + Math.ceil(viewport.viewH / HISTORY_ROW_H) + WINDOW_OVERSCAN * 2)
      const visibleRows = rows.slice(winStart, winEnd)

      /* Ascending renders oldest-first, so load-more (older commits) lives
         at the TOP; descending keeps it at the bottom where it always was. */
      const loadMoreButton = props.hasMore === true
        ? E('button', { ref: loadMoreRef, type: 'button', className: 'board-load-more', disabled: props.busy === true, onClick: requestMore }, t('history.loadMore'))
        : null

      return E('div', { className: 'board-history', ref: historyHostRef }, filterBar,
        E('div', {
          className: 'board-history-scroll',
          ref: historyScrollRef,
          tabIndex: 0,
          onKeyDown: onListKeyDown,
          onPointerDown: historyMarquee.onPointerDown,
          onClickCapture: (event) => {
            if (historyMarquee.swallowRef.current === true) { event.preventDefault(); event.stopPropagation(); return }
            /* v0.19.4: blank click clears — see the changes/tree twins. */
            const target = event.target
            if (target instanceof Element && target.closest('.board-commit,button,input,textarea,select,a') === null) {
              if (props.onPicksChange !== undefined) props.onPicksChange(new Set())
            }
          },
          onPointerDownCapture: (event) => {
            if (isTypingTarget(event.target) === false) event.currentTarget.focus({ preventScroll: true })
          },
          /* Lane hover highlight (GitLens-style trace): copy the hovered row's
             lane into data-hover-lane; generated CSS dims every stroke whose
             data-lane differs. Direct DOM dataset writes on purpose — the
             alternative is re-rendering every row on each hover change. */
          onMouseOver: (event) => {
            const host = event.currentTarget
            const row = event.target instanceof Element ? event.target.closest('.board-commit') : null
            const lane = row === null ? null : row.getAttribute('data-lane')
            if (lane === host.getAttribute('data-hover-lane')) return
            if (lane === null) host.removeAttribute('data-hover-lane')
            else host.setAttribute('data-hover-lane', lane)
          },
          onMouseLeave: (event) => event.currentTarget.removeAttribute('data-hover-lane'),
        },
          rows.length === 0
            ? E('div', { className: 'board-empty' }, dirtyFilter ? t('filter.none') : commitsLoaded ? t('history.empty') : t('status.loading'))
            : null,
          order === 'asc' ? loadMoreButton : null,
          winStart > 0 ? E('div', { key: 'pad-top', style: { height: String(winStart * HISTORY_ROW_H) + 'px' } }) : null,
          visibleRows.map((row) => E(CommitRow, {
            key: row.commit.hash,
            commit: row.commit, row: row, t: t,
            dateFormat: props.dateFormat === 'absolute' ? 'absolute' : 'relative',
            selected: props.selectedHash === row.commit.hash
              || (props.pickedHashes !== undefined && props.pickedHashes.has(row.commit.hash) === true),
            onRowClick: handleRowClick, onOpenDetail: props.onSelect, onMenu: props.onMenu, openMenuAt: props.openMenuAt,
          })),
          winEnd < rows.length ? E('div', { key: 'pad-bottom', style: { height: String((rows.length - winEnd) * HISTORY_ROW_H) + 'px' } }) : null,
          order === 'desc' ? loadMoreButton : null),
        E(MarqueeBox, { box: historyMarquee.box }))
    }

    function CommitDetail(props) {
      const t = props.t
      const detail = props.detail
      const [pickedFiles, setPickedFiles] = useState(() => new Set())
      const fileAnchorRef = useRef(null)
      useEffect(() => {
        setPickedFiles(new Set())
        fileAnchorRef.current = null
      }, [detail === null || detail === undefined ? '' : detail.hash])
      if (detail === null || detail === undefined) return E('div', { className: 'board-empty' }, t('status.loading'))
      const filePaths = detail.files.map((file) => file.path)
      const handleFileClick = (event, file) => {
        const key = file.path
        if (event.shiftKey === true) {
          const anchor = fileAnchorRef.current !== null ? fileAnchorRef.current : filePaths[0]
          const from = filePaths.indexOf(anchor)
          const to = filePaths.indexOf(key)
          if (from >= 0 && to >= 0) {
            const next = new Set(pickedFiles)
            for (let i = Math.min(from, to); i <= Math.max(from, to); i += 1) next.add(filePaths[i])
            setPickedFiles(next)
            props.onSelectFile(file)
            return
          }
        }
        if (isToggleModifier(event) === true) {
          const next = new Set(pickedFiles)
          if (next.has(key)) next.delete(key)
          else next.add(key)
          fileAnchorRef.current = key
          setPickedFiles(next)
          props.onSelectFile(file)
          return
        }
        fileAnchorRef.current = key
        setPickedFiles(new Set([key]))
        props.onSelectFile(file)
      }
      const onDetailKeyDown = (event) => {
        if (isTypingTarget(event.target) === true) return
        if (isToggleModifier(event) === true && event.key.toLowerCase() === 'a') {
          event.preventDefault()
          setPickedFiles(new Set(filePaths))
          return
        }
        if (isToggleModifier(event) === true && event.key.toLowerCase() === 'c' && pickedFiles.size > 0) {
          event.preventDefault()
          copyText(Array.from(pickedFiles).join('\n'))
          return
        }
        if (event.key === 'Escape' && pickedFiles.size > 0) {
          setPickedFiles(new Set())
        }
      }
      return E('div', { className: 'board-detail', tabIndex: -1, onKeyDown: onDetailKeyDown },
        E('div', { className: 'board-detail-head' },
          E('button', { type: 'button', className: 'board-btn board-btn-small', autoFocus: true, onClick: props.onBack }, '← ' + t('detail.back')),
          E('span', { className: 'board-mono' }, detail.shortHash),
          E('span', { className: 'board-detail-author' }, detail.author),
          E('span', { className: 'board-detail-date' }, shortDate(detail.date))),
        E('div', { className: 'board-detail-subject' }, detail.subject),
        detail.body === undefined || detail.body.trim() === '' ? null : E('pre', { className: 'board-detail-body' }, detail.body.trim()),
        E('div', { className: 'board-detail-files-head' }, t('detail.files') + ' · ' + String(detail.files.length)),
        E('div', { className: 'board-detail-files' },
          detail.files.length === 0 ? E('div', { className: 'board-empty' }, t('detail.noFiles')) : null,
          detail.files.map((file) => E('div', {
            key: file.path,
            className: 'board-row board-row-file' + ((pickedFiles.has(file.path) || (pickedFiles.size === 0 && props.selectedPath === file.path)) ? ' board-row-selected' : ''),
            title: file.path,
            /* Same click model as everywhere else (v0.18.3): plain click only
               selects, Shift/Ctrl multi-selects, DOUBLE-click opens the diff. */
            onClick: (event) => handleFileClick(event, file),
            onDoubleClick: () => props.onOpenFile(file),
            onContextMenu: props.onFileMenu === undefined ? undefined : (event) => { event.preventDefault(); props.onFileMenu(event, file) },
          },
            FileTypeGlyph({ path: file.path }),
            E('span', { className: 'board-row-label' }, baseName(file.path)),
            E('span', { className: 'board-row-sub board-row-dir' }, dirName(file.path)),
            file.additions > 0 ? E('span', { className: 'board-stat-add' }, '+' + file.additions) : null,
            file.deletions > 0 ? E('span', { className: 'board-stat-del' }, '-' + file.deletions) : null))))
    }

    /* Worktrees view (v0.22.0): the repository's real working trees, read from
       summary.worktrees (git worktree list --porcelain -z). It is a native tab
       body in the same pane that already hosts history and diff, so the branch
       tree, changes and commit box stay exactly where they are in every chrome.
       Opening a tree switches the panel's repository to that path, and every
       row action stays inside the current panel. Current / primary / locked /
       prunable trees are protected here for the same reasons the host refuses
       them; the host is still the authority. */
    function WorktreesPane(props) {
      const t = props.t
      const items = Array.isArray(props.worktrees) ? props.worktrees : []
      const busy = props.busy === true
      const hasPrunable = items.some((item) => item.prunable === true)
      const [picked, setPicked] = useState(() => new Set())
      const anchorRef = useRef(null)
      const orderedPaths = items.map((item) => item.path)
      const handleRowClick = (event, item) => {
        const key = item.path
        if (event.shiftKey === true) {
          const anchor = anchorRef.current !== null ? anchorRef.current : orderedPaths[0]
          const from = orderedPaths.indexOf(anchor)
          const to = orderedPaths.indexOf(key)
          if (from >= 0 && to >= 0) {
            const next = new Set(picked)
            for (let i = Math.min(from, to); i <= Math.max(from, to); i += 1) next.add(orderedPaths[i])
            setPicked(next)
            return
          }
        }
        if (isToggleModifier(event) === true) {
          const next = new Set(picked)
          if (next.has(key)) next.delete(key)
          else next.add(key)
          anchorRef.current = key
          setPicked(next)
          return
        }
        anchorRef.current = key
        setPicked(new Set([key]))
      }
      const onWtKeyDown = (event) => {
        if (isTypingTarget(event.target) === true) return
        if (isToggleModifier(event) === true && event.key.toLowerCase() === 'a') {
          event.preventDefault()
          setPicked(new Set(orderedPaths))
          return
        }
        if (isToggleModifier(event) === true && event.key.toLowerCase() === 'c' && picked.size > 0) {
          event.preventDefault()
          props.onCopy(Array.from(picked).join('\n'))
          return
        }
        if (event.key === 'Escape' && picked.size > 0) setPicked(new Set())
      }
      const open = (item) => {
        if (item.current === true || item.prunable === true) return
        props.onOpen(item.path)
      }
      const badgesOf = (item) => {
        const badges = []
        if (item.current === true) badges.push({ key: 'current', className: 'board-wt-badge-current', label: t('worktrees.current'), title: undefined })
        if (item.primary === true) badges.push({ key: 'primary', className: 'board-wt-badge-primary', label: t('worktrees.primary'), title: undefined })
        if (item.locked === true) badges.push({ key: 'locked', className: 'board-wt-badge-locked', label: t('worktrees.locked'), title: item.lockReason === '' || item.lockReason === undefined ? t('worktrees.locked') : item.lockReason })
        if (item.prunable === true) badges.push({ key: 'prunable', className: 'board-wt-badge-prunable', label: t('worktrees.prunable'), title: item.pruneReason === '' || item.pruneReason === undefined ? t('worktrees.prunable') : item.pruneReason })
        return badges
      }
      const removable = (item) => item.current !== true && item.primary !== true && item.locked !== true && item.prunable !== true
      return E('div', { className: 'board-wt board-body-worktrees', role: 'region', 'aria-label': t('worktrees.title'), tabIndex: -1, onKeyDown: onWtKeyDown },
        E('div', { className: 'board-wt-head' },
          E('span', { className: 'board-wt-title' }, t('worktrees.title')),
          E('span', { className: 'board-wt-count' }, String(items.length)),
          E('span', { className: 'board-topbar-spacer' }),
          E('button', {
            type: 'button', className: 'board-icon-btn', title: t('worktrees.new'), disabled: busy,
            onClick: props.onCreate,
          }, E(Icon, { name: 'branchCreate', size: 14 })),
          E('button', {
            type: 'button', className: 'board-icon-btn', title: t('worktrees.prune'), disabled: busy || hasPrunable !== true,
            onClick: props.onPrune,
          }, E(Icon, { name: 'trash', size: 14 }))),
        items.length === 0
          ? E('div', { className: 'board-empty' }, t('worktrees.empty'))
          : E('div', { className: 'board-wt-scroll' }, items.map((item) => {
            const badges = badgesOf(item)
            const label = item.detached === true ? t('worktrees.detached') : String(item.branch === undefined || item.branch === '' ? t('worktrees.detached') : item.branch)
            return E('div', {
              key: item.path,
              className: 'board-wt-row' + (item.current === true ? ' board-wt-row-current' : '') + (picked.has(item.path) ? ' board-wt-row-selected' : ''),
              onClick: (event) => handleRowClick(event, item),
              onDoubleClick: () => open(item),
            },
              E('div', { className: 'board-wt-row-main' },
                E('div', { className: 'board-wt-top' },
                  E(Icon, { name: item.detached === true ? 'commit' : 'branch', size: 13 }),
                  E('span', { className: 'board-wt-branch', title: label }, label),
                  badges.length === 0 ? null : E('span', { className: 'board-wt-badges' }, badges.map((badge) => E('span', {
                    key: badge.key, className: 'board-wt-badge ' + badge.className, title: badge.title === undefined ? badge.label : badge.title,
                  }, badge.label)))),
                E('div', { className: 'board-wt-path board-mono', title: item.path }, String(item.path)),
                E('div', { className: 'board-wt-meta' },
                  item.head === undefined || item.head === null || item.head === '' ? null : E('span', { className: 'board-wt-hash board-mono' }, String(item.head).slice(0, 8)),
                  item.pruneReason === '' || item.pruneReason === undefined ? null : E('span', { className: 'board-wt-reason', title: item.pruneReason }, item.pruneReason))),
              E('div', { className: 'board-wt-row-actions' },
                E('button', {
                  type: 'button', className: 'board-icon-btn board-icon-btn-small', title: t('worktrees.open'),
                  disabled: busy || item.current === true || item.prunable === true,
                  onClick: () => open(item),
                }, E(Icon, { name: 'checkout', size: 13 })),
                E('button', {
                  type: 'button', className: 'board-icon-btn board-icon-btn-small', title: t('action.copyPath'),
                  onClick: () => props.onCopy(item.path),
                }, E(Icon, { name: 'copy', size: 13 })),
                E('button', {
                  type: 'button', className: 'board-icon-btn board-icon-btn-small', title: t('worktrees.remove'),
                  disabled: busy || removable(item) !== true,
                  onClick: () => props.onRemove(item),
                }, E(Icon, { name: 'trash', size: 13 }))))
          })))
    }

    /* ============================== panel ============================== */

    /* One diff target for the right-hand docks (issue #28): the inline pane
       and the external chain must build the same ref/id/title, or a second
       click from the inline button would stack a near-duplicate tab. */
    function diffTargetOf(repoRoot, seed) {
      if (repoRoot === null || repoRoot === undefined || seed === null || seed === undefined) return null
      const commitHash = seed.hash !== undefined && seed.hash !== null ? String(seed.hash) : null
      const subject = seed.subject === undefined || seed.subject === null ? '' : String(seed.subject)
      const path = seed.path === undefined || seed.path === null ? '' : String(seed.path)
      const staged = seed.staged === true
      const untracked = seed.untracked === true
      const ref = commitHash !== null
        ? { kind: 'commit', hash: commitHash.slice(0, 7), hashFull: commitHash, subject: subject, worktree: repoRoot, repoRoot: repoRoot }
        : { kind: 'worktree', path: path, staged: staged, untracked: untracked ? true : undefined, worktree: repoRoot, repoRoot: repoRoot }
      const title = commitHash !== null
        ? commitHash.slice(0, 7) + (subject ? ' ' + subject : '')
        : baseName(path)
      const id = commitHash !== null
        ? 'diff:c:' + encodeURIComponent(repoRoot) + ':' + commitHash
        : 'diff:w:' + encodeURIComponent(repoRoot) + ':' + (staged ? 's' : 'u') + ':' + path
      return { commitHash: commitHash, subject: subject, path: path, staged: staged, untracked: untracked, ref: ref, title: title, id: id, repoRoot: repoRoot }
    }

    /* The right-sidebar doors, in the same order the external chain uses:
       better-sidebar with targetedOpen, then the native sidebarRight tab. */
    function sidebarServicesOf(ctx) {
      let betterSidebar
      let sidebarRight
      try { betterSidebar = ctx === undefined || ctx === null ? undefined : ctx.get('betterSidebar') } catch (error) { void error }
      try { sidebarRight = ctx === undefined || ctx === null ? undefined : ctx.get('sidebarRight') } catch (error) { void error }
      return { betterSidebar: betterSidebar, sidebarRight: sidebarRight }
    }

    /* better-sidebar publishes its capability list as `features` (v0.32:
       openFile, targetedOpen, fileActions …); older builds carried the same list
       under `capabilities`. Read whichever is there — reading only the old name
       made this gate vacuous (undefined ⇒ "targeted") and shipped a `target`
       field to a base that could not place it. */
    function betterSidebarTargets(service) {
      if (service === undefined || service === null || typeof service.openTab !== 'function') return false
      const list = Array.isArray(service.features)
        ? service.features
        : (Array.isArray(service.capabilities) ? service.capabilities : null)
      return list === null || list.indexOf('targetedOpen') >= 0
    }

    /* Opening a FILE (not a diff) in the right dock: better-sidebar's openFile
       is its editor tab (type 'editor' + path), gated by the 'openFile'
       feature. The native right sidebar has no editor tab type of its own, so
       that seat cannot serve this verb — the caller renders a disabled entry
       with the reason instead of a click that does nothing (issue #28). */
    function fileDockOf(ctx) {
      const services = sidebarServicesOf(ctx)
      const betterSidebar = services.betterSidebar
      if (betterSidebar === undefined || betterSidebar === null || typeof betterSidebar.openFile !== 'function') return null
      const list = Array.isArray(betterSidebar.features)
        ? betterSidebar.features
        : (Array.isArray(betterSidebar.capabilities) ? betterSidebar.capabilities : null)
      if (list !== null && list.indexOf('openFile') < 0) return null
      return betterSidebar
    }

    /* Repo-relative → the absolute spelling an editor tab wants. Windows roots
       ride backslashes; the dock's address builder normalizes either way. */
    function absolutePathOf(root, path) {
      const leaf = String(path === undefined || path === null ? '' : path)
      if (leaf === '') return ''
      if (leaf.charAt(0) === '/' || /^[A-Za-z]:[\\/]/.test(leaf)) return leaf
      const base = String(root === undefined || root === null ? '' : root).replace(/[\\/]+$/, '')
      return base === '' ? leaf : base + '/' + leaf
    }

    function hasRightSidebar(ctx) {
      const services = sidebarServicesOf(ctx)
      return betterSidebarTargets(services.betterSidebar)
        || (services.sidebarRight !== undefined && services.sidebarRight !== null && typeof services.sidebarRight.openTab === 'function')
    }

    /* The host's own file-preview address (workspace-path/file-address.ts):
       `dsh-resource://` + `file/session/<id>/<per-segment encoded path>`, where
       encodeSegment keeps a drive colon readable ('%3A' → ':'). The plugin used
       to encode every segment blindly, which is right on POSIX and wrong on
       Windows — the host then read 'C%3A' as a file name. */
    function filePreviewAddress(sessionId, path) {
      const encodeSegment = (segment) => encodeURIComponent(segment).replace(/%3A/gi, ':')
      const normalized = String(path === undefined || path === null ? '' : path).replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')
      return 'dsh-resource://file/session/' + encodeSegment(String(sessionId === undefined || sessionId === null ? '' : sessionId))
        + '/' + normalized.split('/').map(encodeSegment).join('/')
    }

    function nativePreviewSeedOf(target, scopeObject) {
      const scopeValue = scopeObject === undefined || scopeObject === null ? {} : scopeObject
      return target.commitHash !== null
        ? { hash: target.commitHash, subject: target.subject, path: target.path, cwd: scopeValue.cwd, repoRoot: target.repoRoot, sessionId: scopeValue.sessionId }
        : { path: target.path, staged: target.staged, untracked: target.untracked ? true : undefined, cwd: scopeValue.cwd, repoRoot: target.repoRoot, sessionId: scopeValue.sessionId }
    }

    /* ====================== cross-repository overview ====================== */
    /* Keep selection, commit and diff state local to each card so actions cannot
       target files in another repository. */

    const ALL_SUMMARY_CONCURRENCY = 2

    function summaryChangeTotal(summary) {
      if (summary === null || summary === undefined) return 0
      const changes = summary.changes
      if (changes === null || changes === undefined) return 0
      return changes.staged.length + changes.unstaged.length + changes.untracked.length + changes.conflicted.length
    }

    function RepoCard(props) {
      const t = props.t
      const repo = props.repo
      const card = props.card === undefined || props.card === null ? {} : props.card
      const summary = card.summary === undefined ? null : card.summary
      const error = card.error === undefined ? null : card.error
      const loading = card.loading === true
      const commitSettings = props.commitSettings === undefined
        ? { model: '', reasoning: '', prompt: '' }
        : props.commitSettings
      const [busy, setBusy] = useState(false)
      const [writeError, setWriteError] = useState(null)
      const [groupBy, setGroupBy] = useState('flat')
      const [foldedDirs, setFoldedDirs] = useState({})
      const [selection, setSelection] = useState(() => new Set())
      const [diff, setDiff] = useState(null)
      const [dialog, setDialog] = useState(null)
      const anchorRef = useRef(null)
      const base = useMemo(() => ({ cwd: repo.path, repoRoot: repo.path }), [repo.path])
      const cardRequest = useCallback((method, payload) => request(method, Object.assign({}, base, payload)), [base])

      const run = async (method, payload) => {
        setBusy(true)
        setWriteError(null)
        try {
          const data = await cardRequest(method, payload)
          props.onReload(repo)
          props.onWrote(repo)
          return data
        } catch (caught) {
          setWriteError(caught instanceof Error ? caught.message : String(caught))
          return undefined
        } finally {
          setBusy(false)
        }
      }

      /* A discard inside a card is still a working-tree overwrite, so it keeps
         invariant 15's handle: the toast lives in the panel's stack (this card
         has no stack of its own), and undoing it runs through THIS repository's
         base — not the panel's currently bound one. */
      const cardUndo = async (undoId) => {
        try {
          const data = await cardRequest('undoApply', { id: undoId })
          if (typeof props.onUndoDone === 'function') props.onUndoDone(undoId)
          props.onReload(repo)
          if (typeof props.onToast === 'function') {
            props.onToast({ text: t('toast.restored') + ' · ' + data.label, icon: 'check', tone: 'ok', ttl: 6000 })
          }
        } catch (caught) {
          setWriteError(caught instanceof Error ? caught.message : String(caught))
        }
      }

      /* Resolve the selection against the CURRENT summary, exactly like the
         single-repository panel: paths move between groups on every stage, so
         the group-prefixed key is the only stable handle. */
      const selectionGroups = () => {
        const groups = { staged: [], other: [], tracked: [], untracked: [] }
        if (summary === null) return groups
        const changes = summary.changes
        const byKey = new Map()
        for (const entry of changes.staged) byKey.set('staged:' + entry.path, entry)
        for (const entry of changes.unstaged) byKey.set('unstaged:' + entry.path, entry)
        for (const entry of changes.untracked) byKey.set('untracked:' + entry.path, entry)
        for (const entry of changes.conflicted) byKey.set('conflicted:' + entry.path, entry)
        for (const key of selection) {
          const entry = byKey.get(key)
          if (entry === undefined) continue
          if (key.indexOf('staged:') === 0) groups.staged.push(entry.path)
          else groups.other.push(entry.path)
          if (key.indexOf('untracked:') === 0) groups.untracked.push(entry.path)
          else groups.tracked.push(entry.path)
        }
        return groups
      }

      const openDiff = async (item, group) => {
        const target = { path: item.path, group: group, patch: null, loading: true, error: null }
        setDiff(target)
        try {
          const data = await cardRequest('diff', { path: item.path, staged: group === 'staged', untracked: group === 'untracked' })
          setDiff((current) => current !== null && current.path === item.path && current.group === group
            ? { path: item.path, group: group, patch: typeof data.patch === 'string' ? data.patch : '', loading: false, error: null }
            : current)
        } catch (caught) {
          setDiff((current) => current !== null && current.path === item.path && current.group === group
            ? { path: item.path, group: group, patch: '', loading: false, error: caught instanceof Error ? caught.message : String(caught) }
            : current)
        }
      }

      const changeMenu = (event, item, group) => {
        if (typeof props.onMenu !== 'function') return
        const items = [
          { id: 'board-diff', icon: 'diff', tone: 'primary', label: t('action.showDiff'), run: () => { void openDiff(item, group) } },
          group === 'staged'
            ? { id: 'board-unstage', icon: 'minus', tone: 'warn', label: t('action.unstage'), run: () => { void run('unstage', { paths: [item.path] }) } }
            : { id: 'board-stage', icon: 'plus', tone: 'success', label: t('action.stage'), run: () => { void run('stage', { paths: [item.path] }) } },
          group === 'ignored' ? null : { id: 'board-discard', icon: 'undo', tone: 'warn', danger: true, label: t('action.discard'), run: () => setDialog({ kind: 'discard', item: item, group: group }) },
          { id: 'board-copy', icon: 'copy', tone: 'secondary', label: t('action.copyPath'), run: () => { if (typeof props.onCopy === 'function') props.onCopy([item.path]) } },
        ]
        props.onMenu(event, items)
      }

      const folderMenu = (event, dir, group) => {
        if (typeof props.onMenu !== 'function') return
        /* Folder heads already fold on click (ChangesPanel's own head button);
           the menu only carries verbs that need a target. */
        const items = [
          { id: 'board-copy-folder', icon: 'copy', tone: 'secondary', label: t('menu.copyFolder'), run: () => { if (typeof props.onCopy === 'function') props.onCopy([dir]) } },
        ]
        if (summary !== null) {
          if (group === 'staged') {
            const paths = summary.changes.staged.filter((entry) => entry.path === dir || entry.path.indexOf(dir + '/') === 0).map((entry) => entry.path)
            if (paths.length > 0) items.push({ id: 'board-unstage-folder', icon: 'minus', tone: 'warn', label: fill(t('menu.unstageFolderN'), { n: paths.length }), run: () => { void run('unstage', { paths: paths }) } })
          } else {
            const paths = summary.changes.unstaged.concat(summary.changes.untracked)
              .filter((entry) => entry.path === dir || entry.path.indexOf(dir + '/') === 0)
              .map((entry) => entry.path)
            if (paths.length > 0) items.push({ id: 'board-stage-folder', icon: 'plus', tone: 'success', label: fill(t('menu.stageFolderN'), { n: paths.length }), run: () => { void run('stage', { paths: paths }) } })
          }
        }
        props.onMenu(event, items)
      }

      const total = summaryChangeTotal(summary)
      const discardDialog = dialog === null ? null : E(ConfirmDialog, {
        t: t,
        title: t('action.discard'),
        text: fill(t('discard.confirm'), { path: dialog.item.path }),
        okLabel: t('confirm.ok'),
        cancelLabel: t('confirm.cancel'),
        onConfirm: () => {
          const target = dialog
          setDialog(null)
          void (async () => {
            const data = await run('discard', { paths: [target.item.path], untracked: target.group === 'untracked', confirm: true })
            if (data === undefined) return
            if (typeof props.onToast !== 'function') return
            if (data.undo === undefined) {
              if (data.undoBlocked === true) {
                props.onToast({ text: fill(t('toast.discardNoUndo'), { path: target.item.path }), icon: 'trash', tone: 'warn' })
              }
              return
            }
            props.onToast({
              text: fill(t('toast.discarded'), { path: target.item.path }),
              icon: 'trash',
              tone: 'warn',
              undoId: data.undo.id,
              actionLabel: t('toast.undo'),
              onAction: () => { void cardUndo(data.undo.id) },
            })
          })()
        },
        onCancel: () => setDialog(null),
      })

      const diffPane = diff === null ? null : E('div', { className: 'board-all-diff' },
        E('div', { className: 'board-all-diff-head' },
          E('span', { className: 'board-all-diff-path', title: diff.path }, diff.path),
          E('button', {
            type: 'button', className: 'board-icon-btn board-icon-btn-small', title: t('toast.close'),
            onClick: () => setDiff(null),
          }, E(Icon, { name: 'close', size: 12 }))),
        E(LineDiff, { t: t, patch: diff.patch, loading: diff.loading }),
        diff.error === null ? null : E('div', { className: 'board-all-card-error' }, diff.error))

      const notice = error === null && writeError === null ? null : E('div', { className: 'board-all-card-error', role: 'alert' },
        E('span', { className: 'board-all-error-text' }, error === null ? writeError : error),
        error === null ? null : E('button', { type: 'button', className: 'board-link', onClick: () => props.onReload(repo) }, t('all.retry')))

      const body = summary === null
        ? (error === null ? E('div', { className: 'board-empty' }, t('status.loading')) : null)
        : E(ChangesPanel, {
            t: t, ctx: props.ctx, summary: summary, busy: busy, compact: props.compact === true, hideHeader: true,
            groupBy: groupBy, onGroupBy: setGroupBy,
            foldedDirs: foldedDirs, onFoldedDirs: setFoldedDirs,
            request: cardRequest, cwd: repo.path, sessionId: props.sessionId, commitSettings: commitSettings, base: base,
            /* Commit-and-push carries its confirm flag with it, same contract as
               the single-repository panel (the label states what it publishes). */
            onCommit: (message, amend, push) => run('commit', { message: message, amend: amend, push: push === true, confirm: push === true }),
            onStage: (entry) => { void run('stage', { paths: [entry.path] }) },
            onUnstage: (entry) => { void run('unstage', { paths: [entry.path] }) },
            onStageAll: (entries) => { void run('stage', { paths: entries.map((entry) => entry.path) }) },
            onUnstageAll: () => { void run('unstage', { paths: (summary === null ? [] : summary.changes.staged).map((entry) => entry.path) }) },
            onDiscard: (entry, group) => setDialog({ kind: 'discard', item: entry, group: group }),
            onDiff: (entry, group) => { void openDiff(entry, group) },
            onChangeMenu: changeMenu,
            onFolderMenu: folderMenu,
            selection: selection,
            onSelectionChange: setSelection,
            anchorRef: anchorRef,
            onBulkStage: () => { const groups = selectionGroups(); if (groups.other.length > 0) void run('stage', { paths: groups.other }) },
            onBulkUnstage: () => { const groups = selectionGroups(); if (groups.staged.length > 0) void run('unstage', { paths: groups.staged }) },
            onCopySelection: () => { const groups = selectionGroups(); if (typeof props.onCopy === 'function') props.onCopy(groups.staged.concat(groups.other)) },
          })

      return E('div', { className: 'board-all-card', 'data-repo': repo.path },
        E('div', { className: 'board-all-card-head' },
          E('span', { className: 'board-all-card-icon', 'aria-hidden': 'true' }, E(Icon, { name: 'repo', size: 14 })),
          E('span', { className: 'board-all-card-name', title: repo.path }, repo.name),
          repo.branch === undefined || repo.branch === null ? null : E('span', { className: 'board-all-card-branch', title: repo.branch },
            E(Icon, { name: 'branch', size: 11 }),
            E('span', null, repo.branch)),
          E('span', { className: 'board-topbar-spacer' }),
          summary === null ? null : E('span', { className: 'board-count' }, String(total)),
          E('button', {
            type: 'button', className: 'board-icon-btn board-icon-btn-small',
            title: t('toolbar.refresh'), 'data-card-refresh': repo.path,
            onClick: () => props.onReload(repo),
          }, E(Icon, { name: 'refresh', size: 12 })),
          typeof props.onRemoveGit === 'function' ? E('button', {
            type: 'button', className: 'board-icon-btn board-icon-btn-small board-all-remove-git',
            title: t('all.removeGit'), 'aria-label': t('all.removeGit'), 'data-card-remove-git': repo.path,
            onClick: () => props.onRemoveGit(repo),
          }, E(Icon, { name: 'trash', size: 12 })) : null,
          E('button', {
            type: 'button', className: 'board-all-open',
            title: t('all.open'), 'data-card-open': repo.path,
            onClick: () => props.onPick(repo),
          }, E(Icon, { name: 'checkout', size: 12 }), E('span', null, t('all.open')))),
        loading === true ? E('span', { className: 'board-all-card-loading' }, t('status.loading')) : null,
        notice,
        diffPane,
        E('div', { className: 'board-all-card-body' }, body),
        discardDialog)
    }

    function AllRepos(props) {
      const t = props.t
      const repos = Array.isArray(props.repos) ? props.repos : []
      const [cards, setCards] = useState({})
      const mountedRef = useRef(true)
      const generationRef = useRef(0)
      const jobsRef = useRef({ active: 0, queued: [], running: [] })
      const cardsRef = useRef(cards)
      cardsRef.current = cards

      useEffect(() => () => { mountedRef.current = false }, [])

      const fetchOne = async (path, generation) => {
        setCards((current) => Object.assign({}, current, {
          [path]: { loading: true, error: null, summary: current[path] === undefined ? null : current[path].summary },
        }))
        try {
          const data = await request('changes', { cwd: path, repoRoot: path })
          if (mountedRef.current !== true || generationRef.current !== generation) return
          setCards((current) => Object.assign({}, current, { [path]: { loading: false, error: null, summary: data } }))
        } catch (caught) {
          if (mountedRef.current !== true || generationRef.current !== generation) return
          setCards((current) => Object.assign({}, current, {
            [path]: {
              loading: false,
              error: caught instanceof Error ? caught.message : String(caught),
              summary: current[path] === undefined ? null : current[path].summary,
            },
          }))
        }
      }

      /* Concurrency-limited fan-out: a workspace with a dozen repositories must
         not spawn a dozen git index reads at once (the host queues only WRITE
         methods per repository). */
      const pump = () => {
        const jobs = jobsRef.current
        const generation = generationRef.current
        while (jobs.active < ALL_SUMMARY_CONCURRENCY && jobs.queued.length > 0) {
          const path = jobs.queued.shift()
          if (jobs.running.indexOf(path) >= 0) continue
          jobs.running.push(path)
          jobs.active += 1
          void fetchOne(path, generation).finally(() => {
            jobs.active -= 1
            jobs.running = jobs.running.filter((entry) => entry !== path)
            if (mountedRef.current === true) pump()
          })
        }
      }

      const enqueue = (path) => {
        const jobs = jobsRef.current
        if (jobs.queued.indexOf(path) >= 0 || jobs.running.indexOf(path) >= 0) return
        jobs.queued.push(path)
        pump()
      }

      const signature = repos.map((repo) => repo.path).join('\n')
      useEffect(() => {
        for (const repo of repos) {
          const card = cardsRef.current[repo.path]
          if (card === undefined || card.summary === undefined || card.summary === null) enqueue(repo.path)
        }
      }, [signature])

      const reload = (repo) => { enqueue(repo.path) }

      const refreshAll = () => {
        generationRef.current += 1
        jobsRef.current = { active: 0, queued: [], running: [] }
        cardsRef.current = {}
        setCards({})
        for (const repo of repos) jobsRef.current.queued.push(repo.path)
        pump()
      }

      /* Totals for the header: how many repositories are dirty, how many
         changes in all, and how many cards are still reading. */
      const stats = { repos: repos.length, changes: 0, loading: 0, errors: 0 }
      for (const repo of repos) {
        const card = cards[repo.path]
        if (card === undefined || card.loading === true) stats.loading += 1
        if (card === undefined) continue
        if (card.error !== undefined && card.error !== null) stats.errors += 1
        stats.changes += summaryChangeTotal(card.summary)
      }
      useEffect(() => {
        if (typeof props.onStats === 'function') props.onStats(stats)
      }, [stats.repos, stats.changes, stats.loading, stats.errors])

      const cardsOut = []
      const cleanOut = []
      for (const repo of repos) {
        const card = cards[repo.path]
        const total = card === undefined || card.summary === undefined || card.summary === null ? -1 : summaryChangeTotal(card.summary)
        if (card !== undefined && card.error === undefined || card !== undefined && card.error === null) {
          if (total === 0) { cleanOut.push(repo); continue }
        }
        cardsOut.push(E(RepoCard, {
          key: repo.path,
          t: t, ctx: props.ctx, sessionId: props.sessionId, repo: repo, card: card,
          compact: props.compact, commitSettings: props.commitSettings,
          onMenu: props.onMenu, onCopy: props.onCopy, onPick: props.onPick, onWrote: props.onWrote,
          onReload: reload, onToast: props.onToast, onUndoDone: props.onUndoDone, onRemoveGit: props.onRemoveGit,
        }))
      }

      return E('div', { className: 'board-all' },
        E('div', { className: 'board-all-head' },
          E('span', { className: 'board-all-title' }, t('all.show')),
          E('span', { className: 'board-all-note' }, stats.loading > 0 ? t('status.loading') : ''),
          E('span', { className: 'board-topbar-spacer' }),
          E('button', {
            type: 'button', className: 'board-icon-btn board-icon-btn-small',
            title: t('toolbar.refresh'), 'data-all-refresh': '',
            onClick: refreshAll,
          }, E(Icon, { name: 'refresh', size: 13 }))),
        repos.length === 0
          ? E('div', { className: 'board-empty' }, t('repo.empty'))
          : E('div', { className: 'board-all-list' },
              /* Clean repositories share the same grid as dirty ones, as
                 compact cards: one repository must never stretch to the full
                 row just because it is the only card left in a section. */
              E('div', { className: 'board-all-grid' }, cardsOut, cleanOut.map((repo) => E('div', { className: 'board-all-clean', key: 'clean-' + repo.path },
                  E(Icon, { name: 'check', size: 12 }),
                  E('span', { className: 'board-all-clean-name', title: repo.path }, repo.name),
                  repo.branch === undefined || repo.branch === null ? null : E('span', { className: 'board-all-clean-branch' }, repo.branch),
                  E('span', { className: 'board-all-clean-note' }, t('changes.empty')),
                  E('button', { type: 'button', className: 'board-link', onClick: () => props.onPick(repo) }, t('all.open')),
                  typeof props.onRemoveGit === 'function' ? E('button', {
                    type: 'button', className: 'board-icon-btn board-icon-btn-small board-all-remove-git',
                    title: t('all.removeGit'), 'aria-label': t('all.removeGit'), 'data-card-remove-git': repo.path,
                    onClick: () => props.onRemoveGit(repo),
                  }, E(Icon, { name: 'trash', size: 12 })) : null)))))
    }

    /* ====================== three-way conflict resolver ====================== */

    const CX_OP_KEYS = {
      merge: 'cx.op.merge',
      rebase: 'cx.op.rebase',
      'cherry-pick': 'cx.op.cherry-pick',
      revert: 'cx.op.revert',
      bisect: 'cx.op.bisect',
    }

    function cxOpName(t, operation) {
      return t(CX_OP_KEYS[operation] || 'cx.op.other')
    }

    function cxJoinParts(first, second) {
      if (first === '') return second
      if (second === '') return first
      return first + (/\n$/.test(first) ? '' : '\n') + second
    }

    function cxChoiceText(segment, choice, aiText) {
      if (choice === 'ours') return segment.ours
      if (choice === 'theirs') return segment.theirs
      if (choice === 'both-ot') return cxJoinParts(segment.ours, segment.theirs)
      if (choice === 'both-to') return cxJoinParts(segment.theirs, segment.ours)
      if (choice === 'ai' && typeof aiText === 'string') return aiText
      return null
    }

    function cxConflictMarkers(segment) {
      return '<<<<<<< ours\n' + cxJoinParts(segment.ours, '=======\n' + segment.theirs) + '\n>>>>>>> theirs\n'
    }

    /** Materialize the result. Unchosen blocks keep standard editable markers. */
    function cxBuildResult(segments, choices, aiTexts) {
      let out = ''
      let ordinal = 0
      const resolvedAi = aiTexts || {}
      for (const segment of segments) {
        if (segment.type === 'text') { out += segment.text; continue }
        const chosen = cxChoiceText(segment, choices[ordinal], resolvedAi[ordinal])
        out += chosen === null ? cxConflictMarkers(segment) : chosen
        ordinal += 1
      }
      return out
    }

    const CX_MARKER_LINE = /^(?:<{7}|>{7}|\|{7}|={7})(?:\s|$)/m

    function ConflictEditor(props) {
      const t = props.t
      const path = props.path
      const base = props.base
      const [reloadTick, setReloadTick] = useState(0)
      const [data, setData] = useState(null)
      const [loading, setLoading] = useState(true)
      const [loadError, setLoadError] = useState(null)
      const [choices, setChoices] = useState({})
      const [aiTexts, setAiTexts] = useState({})
      const [aiBusy, setAiBusy] = useState(null)
      const [mode, setMode] = useState('hunks')
      const [manualText, setManualText] = useState('')
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(null)
      const seqRef = useRef(0)
      const manualSigRef = useRef(null)

      useEffect(() => {
        seqRef.current += 1
        const ticket = seqRef.current
        setLoading(true)
        setLoadError(null)
        setError(null)
        setData(null)
        setChoices({})
        setAiTexts({})
        setAiBusy(null)
        setMode('hunks')
        setManualText('')
        manualSigRef.current = null
        void (async () => {
          try {
            const result = await props.request('conflictGet', Object.assign({}, base, { path: path }))
            if (seqRef.current !== ticket) return
            setData(result)
          } catch (caught) {
            if (seqRef.current !== ticket) return
            setLoadError(caught instanceof Error ? caught.message : String(caught))
          } finally {
            if (seqRef.current === ticket) setLoading(false)
          }
        })()
        return () => { seqRef.current += 1 }
      }, [path, base, reloadTick])

      const textMode = data !== null && data.mode === 'text'
      const conflictCount = textMode ? data.conflicts : 0
      let chosenCount = 0
      for (const key of Object.keys(choices)) if (choices[key] !== undefined && choices[key] !== null) chosenCount += 1
      const missing = Math.max(0, conflictCount - chosenCount)
      const manualHasMarkers = mode === 'manual' && CX_MARKER_LINE.test(manualText)

      const enterManual = () => {
        if (!textMode) return
        const signature = JSON.stringify({ choices: choices, aiTexts: aiTexts })
        if (manualSigRef.current !== signature) {
          setManualText(cxBuildResult(data.segments, choices, aiTexts))
          manualSigRef.current = signature
        }
        setMode('manual')
        setError(null)
      }

      const leaveManual = () => {
        setMode('hunks')
        setError(null)
      }

      const choose = (ordinal, choice) => {
        setChoices((previous) => Object.assign({}, previous, { [ordinal]: choice }))
        setError(null)
      }

      const resolveHunkAi = async (ordinal) => {
        if (!textMode || busy || aiBusy !== null) return
        setAiBusy(ordinal)
        setError(null)
        const settings = props.commitSettings || { model: '', reasoning: '' }
        try {
          const result = await props.request('conflictResolveAi', Object.assign({}, base, {
            path: path, hunkIndex: ordinal, sessionId: props.sessionId,
            model: settings.model, reasoningEffort: settings.reasoning,
          }))
          setAiTexts((previous) => Object.assign({}, previous, { [ordinal]: result.content }))
          setChoices((previous) => Object.assign({}, previous, { [ordinal]: 'ai' }))
        } catch (caught) {
          setError(caught instanceof Error ? caught.message : String(caught))
        } finally {
          setAiBusy(null)
        }
      }

      const resolveFileAi = async () => {
        if (!textMode || busy || aiBusy !== null) return
        setAiBusy('file')
        setError(null)
        const settings = props.commitSettings || { model: '', reasoning: '' }
        const route = effectiveAiRouteOf(props.sessionId, settings)
        try {
          const result = await props.request('conflictResolveAi', Object.assign({}, base, {
            path: path, sessionId: props.sessionId,
            model: route.model, reasoningEffort: route.reasoning,
          }))
          setManualText(result.content)
          manualSigRef.current = '__ai__'
          setMode('manual')
        } catch (caught) {
          setError(caught instanceof Error ? caught.message : String(caught))
        } finally {
          setAiBusy(null)
        }
      }

      const finishAndClose = async () => {
        if (typeof props.onResolved === 'function') await props.onResolved()
        if (typeof props.onClose === 'function') props.onClose()
      }

      const commitText = async (content) => {
        if (busy) return
        setBusy(true)
        setError(null)
        try {
          await props.request('conflictSave', Object.assign({}, base, { path: path, content: content }))
          await finishAndClose()
        } catch (caught) {
          setError(caught instanceof Error ? caught.message : String(caught))
          setBusy(false)
        }
      }

      const save = () => {
        if (!textMode || busy) return
        if (mode === 'manual') {
          if (manualHasMarkers) { setError(t('cx.manualMarkers')); return }
          void commitText(manualText)
          return
        }
        if (missing > 0) { setError(fill(t('cx.pendingCount'), { n: missing })); return }
        void commitText(cxBuildResult(data.segments, choices, aiTexts))
      }

      const takeWhole = async (side) => {
        if (busy) return
        setBusy(true)
        setError(null)
        try {
          await props.request('conflictTake', Object.assign({}, base, { path: path, side: side }))
          await finishAndClose()
        } catch (caught) {
          setError(caught instanceof Error ? caught.message : String(caught))
          setBusy(false)
        }
      }

      const operation = data !== null && data.operation !== null ? data.operation : props.operation
      const progressText = textMode ? (chosenCount + '/' + conflictCount) : ''
      const header = E('div', { className: 'dsp-cx-head' },
        E('div', { className: 'dsp-cx-headtext' },
          E('span', { className: 'dsp-cx-path', title: path }, path),
          E('span', { className: 'dsp-cx-badge' }, cxOpName(t, operation) + (progressText ? ' · ' + progressText : ''))),
        textMode ? E('div', { className: 'board-seg dsp-cx-tabs' },
          E('button', {
            type: 'button', className: 'board-seg-item', 'data-active': mode === 'hunks' ? 'true' : 'false',
            onClick: leaveManual,
          }, t('cx.mode.hunks')),
          E('button', {
            type: 'button', className: 'board-seg-item', 'data-active': mode === 'manual' ? 'true' : 'false',
            onClick: enterManual,
          }, t('cx.mode.manual'))) : null,
        E('button', {
          type: 'button', className: 'board-icon-btn', title: t('cx.close'), 'aria-label': t('cx.close'),
          disabled: busy, onClick: props.onClose,
        }, E(Icon, { name: 'close', size: 14 })))

      let tools = null
      if (data !== null && loading === false) {
        const versions = data.versions || {}
        tools = E('div', { className: 'dsp-cx-tools' },
          textMode ? E('button', {
            type: 'button', className: 'board-btn board-btn-small dsp-cx-ai-btn', disabled: busy || aiBusy !== null,
            onClick: () => { void resolveFileAi() },
          }, aiBusy === 'file' ? t('cx.aiResolving') : t('cx.aiResolveFile')) : null,
          typeof props.onSendToChat === 'function' ? E('button', {
            type: 'button', className: 'board-btn board-btn-small dsp-cx-chat-btn', disabled: busy,
            onClick: () => { props.onSendToChat(path, operation, conflictCount) },
          }, E(Icon, { name: 'send', size: 12 }), E('span', null, t('cx.sendToChat'))) : null,
          E('span', { className: 'dsp-cx-tools-spacer' }),
          E('button', {
            type: 'button', className: 'board-btn board-btn-small', disabled: busy || aiBusy !== null,
            onClick: () => { void takeWhole('ours') },
          }, versions.ours === false ? t('cx.takeOursDeleted') : t('cx.takeOurs')),
          E('button', {
            type: 'button', className: 'board-btn board-btn-small', disabled: busy || aiBusy !== null,
            onClick: () => { void takeWhole('theirs') },
          }, versions.theirs === false ? t('cx.takeTheirsDeleted') : t('cx.takeTheirs')))
      }

      let body = null
      if (loading === true) {
        body = E('div', { className: 'dsp-cx-center' }, t('cx.loading'))
      } else if (loadError !== null) {
        body = E('div', { className: 'dsp-cx-center' },
          E('div', { className: 'dsp-cx-error', role: 'alert' }, t('cx.loadFailed') + ': ' + loadError),
          E('button', { type: 'button', className: 'board-btn board-btn-small', onClick: () => setReloadTick((value) => value + 1) }, t('cx.retry')))
      } else if (!textMode) {
        const reason = data.reason || data.mode
        const message = reason === 'binary' ? t('cx.binary')
          : reason === 'too-large' ? t('cx.tooLarge')
            : reason === 'delete-modify' ? t('cx.deleteModify') : t('cx.unsupported')
        body = E('div', { className: 'dsp-cx-regions' }, E('div', { className: 'dsp-cx-notice', 'data-cx-reason': reason }, message))
      } else if (mode === 'manual') {
        body = E('div', { className: 'dsp-cx-manualwrap' },
          E('textarea', {
            className: 'dsp-cx-manual', value: manualText, spellCheck: false, 'aria-label': t('cx.mode.manual'),
            disabled: busy,
            onChange: (event) => { setManualText(event.target.value); setError(null) },
          }),
          E('div', { className: 'dsp-cx-manual-hint' + (manualHasMarkers ? ' dsp-cx-warn' : '') },
            manualHasMarkers ? t('cx.manualMarkers') : t('cx.manualHint')))
      } else {
        const rendered = []
        let ordinal = 0
        for (let index = 0; index < data.segments.length; index += 1) {
          const segment = data.segments[index]
          if (segment.type === 'text') {
            rendered.push(E('pre', { key: 't' + index, className: 'dsp-cx-auto', 'aria-label': t('cx.empty') }, segment.text))
            continue
          }
          const cid = ordinal
          ordinal += 1
          const choice = choices[cid]
          const primaryPanes = [
            { id: 'ours', label: t('cx.ours'), hint: t('cx.oursHint'), text: segment.ours },
            { id: 'theirs', label: t('cx.theirs'), hint: t('cx.theirsHint'), text: segment.theirs },
          ]
          const options = [
            ['ours', t('cx.acceptOurs')],
            ['theirs', t('cx.acceptTheirs')],
            ['both-ot', t('cx.acceptBothOursFirst')],
            ['both-to', t('cx.acceptBothTheirsFirst')],
          ]
          rendered.push(E('section', { key: 'c' + index, className: 'dsp-cx-block', 'data-cx-choice': choice || '' },
            E('div', { className: 'dsp-cx-block-head' },
              E('div', { className: 'dsp-cx-block-meta' },
                E('strong', null, fill(t('cx.regionLabel'), { n: cid + 1 })),
                E('span', { className: 'dsp-cx-choice-status', 'data-picked': choice ? 'true' : 'false' }, choice === undefined ? t('cx.unselected') : t('cx.choice.' + choice))),
              E('div', { className: 'dsp-cx-choices' }, options.map((option) => E('button', {
                key: option[0], type: 'button', 'data-cx-option': option[0],
                className: 'board-btn board-btn-small dsp-cx-opt' + (choice === option[0] ? ' board-btn-primary' : ''),
                'aria-pressed': choice === option[0] ? 'true' : 'false',
                disabled: busy || aiBusy !== null, onClick: () => choose(cid, option[0]),
              }, option[1])),
                E('button', {
                  key: 'ai', type: 'button', 'data-cx-option': 'ai',
                  className: 'board-btn board-btn-small dsp-cx-opt dsp-cx-ai-btn' + (choice === 'ai' ? ' board-btn-primary' : ''),
                  'aria-pressed': choice === 'ai' ? 'true' : 'false',
                  disabled: busy || aiBusy !== null, onClick: () => { void resolveHunkAi(cid) },
                }, aiBusy === cid ? t('cx.aiResolving') : t('cx.aiResolveHunk')))),
            E('div', { className: 'dsp-cx-panes' }, primaryPanes.map((pane) => E('div', {
              key: pane.id, className: 'dsp-cx-pane', 'data-side': pane.id,
              'data-selected': choice === pane.id ? 'true' : 'false',
            },
              E('div', { className: 'dsp-cx-pane-label', title: pane.hint },
                E('span', null, pane.label), E('small', null, pane.id)),
              E('pre', null, pane.text === '' ? t('cx.empty') : pane.text)))),
            segment.base !== '' ? E('details', { className: 'dsp-cx-base-fold' },
              E('summary', { title: t('cx.baseHint') }, t('cx.base') + ' (base)'),
              E('pre', null, segment.base)) : null,
            choice === 'ai' && typeof aiTexts[cid] === 'string' ? E('div', { className: 'dsp-cx-ai-preview' },
              E('div', { className: 'dsp-cx-ai-preview-label' }, t('cx.aiPreview')),
              E('pre', null, aiTexts[cid] === '' ? t('cx.empty') : aiTexts[cid])) : null))
        }
        body = E('div', { className: 'dsp-cx-regions' }, rendered)
      }

      let footer = null
      if (data !== null && loading === false && textMode) {
        const status = busy ? t('cx.saving')
          : mode === 'manual' ? (manualHasMarkers ? t('cx.manualMarkers') : t('cx.manualHint'))
            : (missing > 0 ? fill(t('cx.pendingCount'), { n: missing }) : t('cx.ready'))
        const saveDisabled = busy || (mode === 'manual' ? manualHasMarkers : missing > 0)
        footer = E('div', { className: 'dsp-cx-foot' },
          E('div', { className: 'dsp-cx-status' + (manualHasMarkers ? ' dsp-cx-warn' : '') }, status),
          E('div', { className: 'dsp-cx-foot-actions' },
            E('button', { type: 'button', className: 'board-btn', disabled: busy, onClick: props.onClose }, t('confirm.cancel')),
            E('button', {
              type: 'button', className: 'board-btn board-btn-primary', disabled: saveDisabled, 'data-cx-save': '',
              onClick: save,
            }, mode === 'manual' ? t('cx.saveManual') : t('cx.applyStage'))))
      }

      return E('div', {
        className: 'dsp-cx-inline', role: 'region', 'aria-label': t('cx.title'), 'data-cx-mode': data === null ? '' : data.mode,
        onKeyDown: (event) => { if (event.key === 'Escape' && busy !== true) { event.stopPropagation(); props.onClose() } },
      },
        header, tools,
        error === null ? null : E('div', { className: 'dsp-cx-error', role: 'alert' }, error),
        body, footer)
    }

    function Panel(props) {
      const scope = props.scope
      const t = props.t
      const activeCtx = props.ctx || runtimeCtx
      const hostRef = useRef(null)
      const railHostRef = useRef(null)
      const [size, setSize] = useState({ width: 0, height: 0 })
      const [repoState, setRepoState] = useState(null)
      const [repoRoot, setRepoRoot] = useState(null)
      const [repoScanBusy, setRepoScanBusy] = useState(false)
      const [initBusy, setInitBusy] = useState(false)
      /* Only a COMPLETED scan that listed no checkout and bound no root means
         this workspace is not a Git repository (repoState === null is still
         loading, and must never flash the standalone view first). */
      const nonGitWorkspace = repoState !== null && Array.isArray(repoState.repos)
        && repoState.repos.length === 0 && repoRoot === null
      const [summary, setSummary] = useState(null)
      // Ignored files are opt-in: --ignored walks the ignore rules, and nobody
      // needs node_modules listed while they are writing a commit message.
      const [showIgnored, setShowIgnored] = useState(false)
      const [branches, setBranches] = useState(null)
      const [commits, setCommits] = useState([])
      /* Issue #33: an empty commit list is either "this repository has no
         commits" or "the log has not answered yet", and the panel rendered both
         as the former. This flag is what tells them apart: it flips once a page
         of log has actually landed (or a cached page seeded it) and resets on a
         repository switch. */
      const [commitsLoaded, setCommitsLoaded] = useState(false)
      const [hasMore, setHasMore] = useState(false)
      const [error, setError] = useState(null)
      /* Named failure code (push-rejected / pull-conflict / ...), kept beside
         the raw message so the banner can lead with an actionable sentence. */
      const [errorCode, setErrorCode] = useState(null)
      const [note, setNote] = useState(null)
      const [busy, setBusy] = useState(false)
      /* Refs the async plumbing cannot get from state: how many guarded
         operations overlap (the badge must stay on until the LAST one ends,
         instead of flickering off when the first finishes), the pick the
         shared repo/branch watchers compare against synchronously, and the
         current remote availability (see refresh below). */
      const busyDepthRef = useRef(0)
      const repoRootRef = useRef(repoRoot)
      /* remoteReady is read by refresh(), which must not be re-created when the
         first branch load flips it: a changing refresh identity re-runs the
         mount effect and starts a second full load for the same repository. */
      const remoteReadyRef = useRef(false)
      const [view, setView] = useState('history')
      /* Issue #37: "current repository" is the default view; "all repositories"
         is a mode of the same panel, remembered per browser like the tree and
         pane state are. It never changes which repository the session is bound
         to — the overview is read/write on every card independently. */
      const [viewMode, setViewMode] = useState(readViewMode)
      const allMode = viewMode === 'all'
      const [allStats, setAllStats] = useState({ repos: 0, changes: 0, loading: 0, errors: 0 })
      /* Pane sizes are remembered per surface (see the pane sizing core). The ref
         is the value the pointer handlers write through: a drag updates state for
         the preview and the ref for the single write that pointerup performs. */
      const [panes, setPanes] = useState(readPanes)
      const panesRef = useRef(panes)
      const [treeOpen, setTreeOpen] = useState(panes.treeOpen)
      const [paneDragging, setPaneDragging] = useState(null)
      const [paneSizes, setPaneSizes] = useState({})
      /* The float pane this panel is drawn in, or null while it is docked. The
         dock face exposes operations only, so the state comes from the float
         layer's own marker around this panel — the same marker carries the pane
         id dock() needs to put it back. */
      const [floatPaneId, setFloatPaneId] = useState(null)
      const bodyRef = useRef(null)
      const [bodyBox, setBodyBox] = useState({ width: 0, height: 0 })
      const [detail, setDetail] = useState(null)
      const [selectedHash, setSelectedHash] = useState(null)
      const [selectedPath, setSelectedPath] = useState(null)
      /* The path the inline diff is actually showing. selectedPath is the row
         the user clicked; a multi-file patch lets LineDiff switch files inside
         the pane, and the header + the right-sidebar hand-off must follow that
         switch (issue #28). */
      const [diffPath, setDiffPath] = useState(null)
      const [patch, setPatch] = useState('')
      const [patchLoading, setPatchLoading] = useState(false)
      /* The compact chrome's lower window is tabbed (history | diff) instead of
         split, so opening a file does not take the history list away: the diff
         gets its own tab and the user can switch back (v0.26.0). */
      const [splitTab, setSplitTab] = useState('history')
      const [navTab, setNavTab] = useState('changes')
      const [branchSplitRatio, setBranchSplitRatio] = useState(() => {
        try {
          const raw = Number(localStorage.getItem('dsh-git-board:branch-split-ratio'))
          if (Number.isFinite(raw) && raw >= 0.15 && raw <= 0.85) return raw
        } catch (error) { void error }
        return 0.70
      })
      const [conflictChangesRatio, setConflictChangesRatio] = useState(0.28)
      const branchSplitRef = useRef(null)
      const conflictSplitRef = useRef(null)
      const startSimpleSplitDrag = (event, hostRef, setRatio, invert, persistKey) => {
        if (event.button !== 0 && event.pointerType === 'mouse') return
        const host = hostRef.current
        if (!host) return
        event.preventDefault()
        const rect = host.getBoundingClientRect()
        if (rect.height <= 0) return
        let latest = null
        document.body.classList.add('board-pane-dragging', 'board-pane-dragging-h')
        const onMove = (moveEvent) => {
          const raw = (moveEvent.clientY - rect.top) / rect.height
          const next = Math.max(0.15, Math.min(0.85, invert ? (1 - raw) : raw))
          latest = next
          setRatio(next)
        }
        const onUp = () => {
          document.body.classList.remove('board-pane-dragging', 'board-pane-dragging-h')
          if (persistKey && latest !== null) {
            try { localStorage.setItem(persistKey, String(latest)) } catch (error) { void error }
          }
          window.removeEventListener('pointermove', onMove)
          window.removeEventListener('pointerup', onUp)
          window.removeEventListener('pointercancel', onUp)
        }
        window.addEventListener('pointermove', onMove)
        window.addEventListener('pointerup', onUp)
        window.addEventListener('pointercancel', onUp)
      }
      useEffect(() => {
        if (splitTab === 'diff' && patch === '' && patchLoading === false) setSplitTab('history')
      }, [splitTab, patch, patchLoading])
      /* v0.26.3: the row fires onDiff from its single click now, so a double
         click used to open the same diff three times — and the responses raced
         (a slow first request could land after the second and paint the wrong
         file under the new title). `diffSeq` stamps each request and only the
         newest one is allowed to write; `diffLast` swallows the burst a double
         click produces. */
      const diffSeq = useRef(0)
      const diffLast = useRef({ key: '', at: 0 })
      /* What the open diff pane shows (v0.13.5): the pane is shared by the
         commit detail (hash + subject) and the working tree (staged or not),
         and the selection menu's payload must say which. Cleared everywhere
         the patch is cleared. */
      const [diffContext, setDiffContext] = useState(null)
      /* v0.27: closing / switching away must also invalidate the request in
         flight and reset the double-click guard. Without the stamp bump a
         late response repainted the closed pane; without the diffLast reset
         reopening the same file within 400ms was swallowed. */
      const resetDiff = useCallback(() => {
        diffSeq.current += 1
        diffLast.current = { key: '', at: 0 }
        setPatch('')
        setPatchLoading(false)
        setDiffContext(null)
        setDiffPath(null)
      }, [])
      /* ---- conversation checkpoints (rollback integration) ---- */
      const hasActiveSession = typeof scope.sessionId === 'string' && scope.sessionId !== '' && scope.sessionId !== 'default'
      const checkpointsSessionId = typeof scope.sessionId === 'string' ? scope.sessionId : 'default'
      /* Repository-scope checkpoint calls need an actual checkout: the picked
         repo root when there is one, otherwise the workspace cwd. */
      const rollbackCwd = typeof repoRoot === 'string' && repoRoot !== ''
        ? repoRoot
        : (typeof scope.cwd === 'string' && scope.cwd !== '' ? scope.cwd : undefined)
      /* A click on a repo-scope session heading may remount this panel for the
         target session. Within five seconds the remount keeps the mode the
         user was just looking at instead of snapping back to the defaults. */
      const [changesMode, setChangesMode] = useState(() => {
        if (rememberedCpNav !== null && (Date.now() - rememberedCpNav.at) < CHECKPOINTS_REMEMBER_TTL_MS
          && (rememberedCpNav.changesMode === 'checkpoints' || rememberedCpNav.changesMode === 'changes')) return rememberedCpNav.changesMode
        return 'changes'
      })
      const [checkpointsScope, setCheckpointsScope] = useState(() => {
        if (rememberedCpNav !== null && (Date.now() - rememberedCpNav.at) < CHECKPOINTS_REMEMBER_TTL_MS
          && (rememberedCpNav.scope === 'repo' || rememberedCpNav.scope === 'session')) return rememberedCpNav.scope
        return hasActiveSession ? 'session' : 'repo'
      })
      const [checkpoints, setCheckpoints] = useState([])
      const [checkpointsStorage, setCheckpointsStorage] = useState(null)
      const [checkpointsLoading, setCheckpointsLoading] = useState(false)
      const cpLoadSeqRef = useRef(0)
      const [expandedCheckpointId, setExpandedCheckpointId] = useState(null)
      const [checkpointFiles, setCheckpointFiles] = useState(() => ({}))
      const [checkpointFilesLoading, setCheckpointFilesLoading] = useState(() => ({}))
      /* { id, kind } while one checkpoint action is in flight, so the pressed
         button (and only it) can show its busy label. */
      const [checkpointBusy, setCheckpointBusy] = useState(null)
      const [checkpointConfirmClear, setCheckpointConfirmClear] = useState(false)
      const [checkpointClearing, setCheckpointClearing] = useState(false)
      /* Filled by ChangesPanel: sets the commit message only while it is empty. */
      const commitPrefillRef = useRef(null)

      /* A standalone panel has no session context: use the repository scope
         instead of showing the old "session only" empty page. */
      useEffect(() => {
        if (hasActiveSession !== true && checkpointsScope !== 'repo') setCheckpointsScope('repo')
      }, [hasActiveSession, checkpointsScope])

      useEffect(() => {
        setExpandedCheckpointId(null)
        setCheckpointConfirmClear(false)
      }, [checkpointsScope])

      const checkpointOwnerSession = useCallback((checkpoint) => {
        if (checkpoint !== null && checkpoint !== undefined && typeof checkpoint.sessionId === 'string' && checkpoint.sessionId !== '') return checkpoint.sessionId
        return checkpointsSessionId
      }, [checkpointsSessionId])

      const failCheckpoint = useCallback((prefixKey, caught) => {
        setErrorCode(null)
        setError(t(prefixKey) + (caught instanceof Error ? caught.message : String(caught)))
      }, [t])

      const loadCheckpoints = useCallback(async () => {
        const useSession = checkpointsScope === 'session' && hasActiveSession === true
        const seq = cpLoadSeqRef.current + 1
        cpLoadSeqRef.current = seq
        if (useSession !== true && (rollbackCwd === undefined || rollbackCwd === '')) {
          setCheckpoints([])
          setCheckpointsLoading(false)
          return
        }
        const cacheKey = useSession === true ? 'session:' + checkpointsSessionId : 'repo:' + rollbackCwd
        let cacheHit = false
        /* Paint from cache synchronously, then revalidate silently. A session
           miss may seed itself from the matching slice of the cached repo list
           (at most eight rows) while the session-scoped answer is in flight. */
        const cached = checkpointCacheGet(cacheKey)
        if (cached !== null) {
          cacheHit = true
          setCheckpoints(cached.checkpoints)
          setCheckpointsStorage(cached.storage)
          setCheckpointsLoading(false)
        } else if (useSession === true) {
          const repoCached = checkpointCacheGet('repo:' + rollbackCwd)
          if (repoCached !== null) {
            const subset = repoCached.checkpoints.filter((item) => item && item.sessionId === checkpointsSessionId).slice(0, 8)
            if (subset.length > 0) {
              cacheHit = true
              setCheckpoints(subset)
              setCheckpointsStorage(repoCached.storage)
              setCheckpointsLoading(false)
            }
          }
        }
        if (cacheHit !== true) setCheckpointsLoading(true)
        try {
          const query = useSession === true
            ? { sessionId: checkpointsSessionId, scope: 'session', cwd: rollbackCwd }
            : { cwd: rollbackCwd, scope: 'repo' }
          const data = await request('rollbackStatus', query)
          /* A newer load (fast scope/session switches) owns the paint now. */
          if (cpLoadSeqRef.current !== seq) return
          const raw = data !== null && typeof data === 'object' && Array.isArray(data.checkpoints) ? data.checkpoints : []
          /* closedAt is absent from the repo listing contract, so only an
             explicit null (turn still open) is skipped. */
          const active = pickActiveCheckpoints(raw)
          const storage = data !== null && typeof data === 'object' && data.storage !== null && typeof data.storage === 'object' ? data.storage : null
          checkpointCacheSet(cacheKey, active, storage)
          setCheckpoints(active)
          setCheckpointsStorage(storage)
          /* Warm the other scope after paint. It only writes the cache: the
             visible list belongs exclusively to the current request. */
          if (hasActiveSession === true && typeof rollbackCwd === 'string' && rollbackCwd !== '') {
            setTimeout(() => {
              const otherKey = useSession === true ? 'repo:' + rollbackCwd : 'session:' + checkpointsSessionId
              const existing = checkpointCacheGet(otherKey)
              if (existing !== null && (Date.now() - existing.at) < CHECKPOINTS_PREFETCH_STALE_MS) return
              const otherQuery = useSession === true
                ? { cwd: rollbackCwd, scope: 'repo' }
                : { sessionId: checkpointsSessionId, scope: 'session', cwd: rollbackCwd }
              Promise.resolve()
                .then(() => request('rollbackStatus', otherQuery))
                .then((otherData) => {
                  const otherRaw = otherData !== null && typeof otherData === 'object' && Array.isArray(otherData.checkpoints) ? otherData.checkpoints : []
                  const otherStorage = otherData !== null && typeof otherData === 'object' && otherData.storage !== null && typeof otherData.storage === 'object' ? otherData.storage : null
                  checkpointCacheSet(otherKey, pickActiveCheckpoints(otherRaw), otherStorage)
                })
                .catch((error) => { void error })
            }, 60)
          }
        } catch (caught) {
          if (cpLoadSeqRef.current !== seq) return
          /* A failed background refresh of a cached list stays silent. */
          if (cacheHit !== true) {
            setErrorCode(null)
            setError(caught instanceof Error ? caught.message : String(caught))
          }
        } finally {
          if (cpLoadSeqRef.current === seq) setCheckpointsLoading(false)
        }
      }, [checkpointsScope, hasActiveSession, checkpointsSessionId, rollbackCwd])

      useEffect(() => {
        if (changesMode === 'checkpoints' || nonGitWorkspace === true) void loadCheckpoints()
      }, [changesMode, nonGitWorkspace, loadCheckpoints])

      const loadCheckpointFiles = useCallback(async (checkpointId, ownerSessionId) => {
        const sid = typeof ownerSessionId === 'string' && ownerSessionId !== '' ? ownerSessionId : checkpointsSessionId
        if (typeof sid !== 'string' || sid === '' || sid === 'default' || !checkpointId) return []
        setCheckpointFilesLoading((prev) => Object.assign({}, prev, { [checkpointId]: true }))
        try {
          const data = await request('rollbackTurnFiles', { sessionId: sid, checkpointId: checkpointId })
          const files = data !== null && typeof data === 'object' && Array.isArray(data.files) ? data.files : []
          setCheckpointFiles((prev) => Object.assign({}, prev, { [checkpointId]: files }))
          return files
        } catch (caught) {
          setErrorCode(null)
          setError(caught instanceof Error ? caught.message : String(caught))
          return []
        } finally {
          setCheckpointFilesLoading((prev) => {
            const next = Object.assign({}, prev)
            delete next[checkpointId]
            return next
          })
        }
      }, [checkpointsSessionId])

      const toggleCheckpoint = useCallback((checkpoint) => {
        if (!checkpoint || typeof checkpoint.id !== 'string') return
        const checkpointId = checkpoint.id
        setExpandedCheckpointId((prev) => {
          const next = prev === checkpointId ? null : checkpointId
          if (next !== null && checkpointFiles[next] === undefined) void loadCheckpointFiles(next, checkpointOwnerSession(checkpoint))
          return next
        })
      }, [checkpointFiles, loadCheckpointFiles, checkpointOwnerSession])

      const openCheckpointDiff = useCallback(async (checkpoint, file) => {
        if (!checkpoint || !file) return
        const sid = checkpointOwnerSession(checkpoint)
        if (typeof sid !== 'string' || sid === '' || sid === 'default') return
        const cpRun = diffSeq.current + 1
        diffSeq.current = cpRun
        setSelectedPath(file.path)
        setDiffPath(file.path)
        setSplitTab('diff')
        setView((current) => current === 'worktrees' ? 'history' : current)
        setDiffContext({ kind: 'checkpoint', checkpointId: checkpoint.id, turn: checkpoint.turn })
        setPatchLoading(true)
        setPatch('')
        try {
          const data = await request('rollbackTurnDiff', { sessionId: sid, checkpointId: checkpoint.id, path: file.path })
          if (diffSeq.current === cpRun) setPatch(data && typeof data.patch === 'string' ? data.patch : '')
        } catch (caught) {
          if (diffSeq.current === cpRun) {
            setErrorCode(null)
            setError(caught instanceof Error ? caught.message : String(caught))
          }
        } finally {
          if (diffSeq.current === cpRun) setPatchLoading(false)
        }
      }, [checkpointOwnerSession])

      const stageCheckpointTurn = useCallback(async (checkpoint) => {
        if (!checkpoint || checkpointBusy !== null) return
        setCheckpointBusy({ id: checkpoint.id, kind: 'stage' })
        try {
          let files = checkpointFiles[checkpoint.id]
          if (files === undefined) files = await loadCheckpointFiles(checkpoint.id, checkpointOwnerSession(checkpoint))
          const stageable = (Array.isArray(files) ? files : []).filter((f) => f && (f.exists === true || f.change === 'deleted')).map((f) => f.path)
          if (stageable.length === 0) {
            setNote(t('checkpoints.noChanges'))
            return
          }
          /* `run` and `refresh` are declared later in Panel (runtime closure,
             not render-time deps): listing them here would hit the TDZ. */
          const result = await run('stage', { paths: stageable })
          if (result !== undefined) {
            const prefill = commitPrefillRef.current
            const draft = typeof checkpoint.messageText === 'string' ? checkpoint.messageText.trim().replace(/\s+/g, ' ').slice(0, 72) : ''
            const filled = draft !== '' && typeof prefill === 'function' && prefill(draft) === true
            setNote(fill(t(filled === true ? 'checkpoints.stagedFilled' : 'checkpoints.staged'), { n: stageable.length }))
          }
        } catch (caught) {
          failCheckpoint('checkpoints.stageFailed', caught)
        } finally {
          setCheckpointBusy(null)
        }
      }, [checkpointBusy, checkpointFiles, loadCheckpointFiles, checkpointOwnerSession, failCheckpoint, t])

      /* Restores worktree files only (conversation is not rewound). `paths`
         omitted = the whole turn; one path = that file's restore button. */
      const restoreCheckpointFiles = useCallback(async (checkpoint, paths) => {
        if (!checkpoint || checkpointBusy !== null) return
        const sid = checkpointOwnerSession(checkpoint)
        if (typeof sid !== 'string' || sid === '' || sid === 'default') return
        setCheckpointBusy({ id: checkpoint.id, kind: 'restore' })
        try {
          const payload = { sessionId: sid, checkpointId: checkpoint.id, cwd: rollbackCwd }
          if (Array.isArray(paths)) payload.paths = paths
          const data = await request('rollbackRestoreFiles', payload)
          const restored = data !== null && typeof data === 'object' && Array.isArray(data.restoredPaths) ? data.restoredPaths : (Array.isArray(paths) ? paths : [])
          checkpointCacheForget(sid, rollbackCwd)
          setNote(fill(t('checkpoints.restored'), { n: restored.length }))
          await loadCheckpointFiles(checkpoint.id, sid)
          await refresh()
        } catch (caught) {
          failCheckpoint('checkpoints.restoreFailed', caught)
        } finally {
          setCheckpointBusy(null)
        }
      }, [checkpointBusy, checkpointOwnerSession, rollbackCwd, loadCheckpointFiles, failCheckpoint, t])

      const copyCheckpointPatch = useCallback(async (checkpoint) => {
        if (!checkpoint || checkpointBusy !== null) return
        const sid = checkpointOwnerSession(checkpoint)
        if (typeof sid !== 'string' || sid === '' || sid === 'default') return
        setCheckpointBusy({ id: checkpoint.id, kind: 'copy' })
        try {
          let files = checkpointFiles[checkpoint.id]
          if (files === undefined) files = await loadCheckpointFiles(checkpoint.id, sid)
          const parts = []
          for (const file of (Array.isArray(files) ? files : [])) {
            if (!file || typeof file.path !== 'string') continue
            const data = await request('rollbackTurnDiff', { sessionId: sid, checkpointId: checkpoint.id, path: file.path })
            const patchText = data !== null && typeof data === 'object' && typeof data.patch === 'string' ? data.patch : ''
            if (patchText !== '') parts.push(patchText.charAt(patchText.length - 1) === '\n' ? patchText : patchText + '\n')
          }
          if (parts.length === 0) {
            setNote(t('checkpoints.noChanges'))
            return
          }
          if (typeof navigator === 'undefined' || navigator.clipboard === undefined || navigator.clipboard === null || typeof navigator.clipboard.writeText !== 'function') {
            throw new Error('clipboard unavailable')
          }
          await navigator.clipboard.writeText(parts.join('\n'))
          setNote(fill(t('checkpoints.patchCopied'), { n: parts.length }))
        } catch (caught) {
          failCheckpoint('checkpoints.patchFailed', caught)
        } finally {
          setCheckpointBusy(null)
        }
      }, [checkpointBusy, checkpointFiles, loadCheckpointFiles, checkpointOwnerSession, failCheckpoint, t])

      const deleteCheckpoint = useCallback(async (checkpoint) => {
        if (!checkpoint || checkpointBusy !== null) return
        const sid = checkpointOwnerSession(checkpoint)
        if (typeof sid !== 'string' || sid === '' || sid === 'default') return
        setCheckpointBusy({ id: checkpoint.id, kind: 'delete' })
        try {
          const payload = { sessionId: sid, checkpointId: checkpoint.id }
          if (rollbackCwd !== undefined && rollbackCwd !== '') payload.cwd = rollbackCwd
          const data = await request('rollbackDelete', payload)
          const freshStorage = data !== null && typeof data === 'object' && data.storage !== null && typeof data.storage === 'object' ? data.storage : null
          checkpointCacheRemoveItem(sid, rollbackCwd, checkpoint.id, freshStorage, checkpoint.sizeBytes)
          setCheckpoints((prev) => prev.filter((item) => item.id !== checkpoint.id))
          if (data !== null && typeof data === 'object' && data.storage !== null && typeof data.storage === 'object') {
            setCheckpointsStorage(data.storage)
          } else {
            /* No fresh storage block: keep the toolbar honest locally. */
            setCheckpointsStorage((prev) => prev === null ? prev : Object.assign({}, prev, {
              totalCount: Math.max(0, (typeof prev.totalCount === 'number' ? prev.totalCount : 1) - 1),
              totalBytes: Math.max(0, (typeof prev.totalBytes === 'number' ? prev.totalBytes : 0) - (typeof checkpoint.sizeBytes === 'number' ? checkpoint.sizeBytes : 0)),
            }))
          }
          setExpandedCheckpointId((prev) => (prev === checkpoint.id ? null : prev))
          setCheckpointFiles((prev) => {
            const next = Object.assign({}, prev)
            delete next[checkpoint.id]
            return next
          })
          setNote(t('checkpoints.deletedNote'))
        } catch (caught) {
          failCheckpoint('checkpoints.deleteFailed', caught)
        } finally {
          setCheckpointBusy(null)
        }
      }, [checkpointBusy, checkpointOwnerSession, rollbackCwd, failCheckpoint, t])

      const clearCheckpoints = useCallback(async (expiredOnly) => {
        if (checkpointClearing === true) return
        setCheckpointClearing(true)
        try {
          const useSession = checkpointsScope === 'session' && hasActiveSession === true
          const payload = expiredOnly === true
            ? { scope: 'all', expiredOnly: true }
            : (useSession === true ? { sessionId: checkpointsSessionId, scope: 'session' } : { cwd: rollbackCwd, scope: 'repo' })
          const data = await request('rollbackClear', payload)
          const removed = data !== null && typeof data === 'object' && typeof data.removedCount === 'number' ? data.removedCount : 0
          if (expiredOnly === true || useSession !== true) CHECKPOINTS_CACHE.clear()
          else checkpointCacheForget(checkpointsSessionId, rollbackCwd)
          if (data !== null && typeof data === 'object' && data.storage !== null && typeof data.storage === 'object') setCheckpointsStorage(data.storage)
          setCheckpointConfirmClear(false)
          setExpandedCheckpointId(null)
          setCheckpointFiles({})
          setNote(fill(t('checkpoints.cleared'), { n: removed }))
          await loadCheckpoints()
        } catch (caught) {
          failCheckpoint('checkpoints.clearFailed', caught)
        } finally {
          setCheckpointClearing(false)
        }
      }, [checkpointClearing, checkpointsScope, hasActiveSession, checkpointsSessionId, rollbackCwd, loadCheckpoints, failCheckpoint, t])

      const rewindCheckpointTurn = useCallback(async (checkpoint) => {
        if (!checkpoint || checkpointBusy !== null) return
        /* Rewinding also truncates conversation state: only the session that
           owns the checkpoint may do it. Repo-view rows from other sessions
           stay visible but disabled. */
        if (hasActiveSession !== true || checkpoint.sessionId !== checkpointsSessionId) return
        setCheckpointBusy({ id: checkpoint.id, kind: 'rewind' })
        try {
          const payload = checkpoint.messageId
            ? { sessionId: checkpointsSessionId, messageId: checkpoint.messageId }
            : { sessionId: checkpointsSessionId, turn: checkpoint.turn }
          const result = await request('rollbackToPoint', payload)
          checkpointCacheForget(checkpointsSessionId, rollbackCwd)
          if (result !== null && typeof result === 'object') {
            const hidden = Array.isArray(result.hiddenTurns) ? result.hiddenTurns : []
            const hiddenRanges = Array.isArray(result.hiddenRanges) ? result.hiddenRanges : []
            setRollbackHiddenTurns(checkpointsSessionId, hidden)
            setRollbackHiddenRanges(checkpointsSessionId, hiddenRanges)
          }
          setExpandedCheckpointId(null)
          await loadCheckpoints()
          await refresh()
        } catch (caught) {
          failCheckpoint('checkpoints.rewindFailed', caught)
        } finally {
          setCheckpointBusy(null)
        }
      }, [checkpointsSessionId, checkpointBusy, hasActiveSession, loadCheckpoints, failCheckpoint, t])
      /* ---- multi-select (issue #13): the change list's selection lives here
         so the right-click menu, the keyboard and the selection bar act on one
         set; the branch tree and the history keep theirs closer to their rows
         (BranchTree-internal / pickedCommits below). ---- */
      const [changeSelection, setChangeSelection] = useState(() => new Set())
      const changeAnchor = useRef(null)
      const [pickedCommits, setPickedCommits] = useState(() => new Set())
      /* The branch tree reports its picks up (onPicksChange) so the rail can act
         on the selection: "select main, press pull" must pull main, not HEAD. */
      const [branchPicks, setBranchPicks] = useState(() => new Set())
      /* Selections are mutually exclusive. Clear the other lists only when
         ownership changes; repeated drag frames keep their current epochs. */
      const [pickEpochs, setPickEpochs] = useState(() => ({ changes: 0, history: 0, tree: 0 }))
      const pickOwnerRef = useRef(null)
      const clearPicksExcept = useCallback((owner) => {
        if (pickOwnerRef.current === owner) return
        pickOwnerRef.current = owner
        if (owner !== 'tree') setBranchPicks((previous) => previous.size === 0 ? previous : new Set())
        setPickEpochs((previous) => ({
          changes: owner === 'changes' ? previous.changes : previous.changes + 1,
          history: owner === 'history' ? previous.history : previous.history + 1,
          tree: owner === 'tree' ? previous.tree : previous.tree + 1,
        }))
      }, [])
      useEffect(() => { if (pickEpochs.changes > 0) setChangeSelection((previous) => previous.size === 0 ? previous : new Set()) }, [pickEpochs.changes])
      useEffect(() => { if (pickEpochs.history > 0) setPickedCommits((previous) => previous.size === 0 ? previous : new Set()) }, [pickEpochs.history])
      /* Forwarders: the raw setters wrapped so EVERY selection gesture reports
         an owner. The updates arrive either as a Set or as a functional
         updater (the memoised rows hold stale closures) — forwarded as-is. */
      const onBranchPicks = useCallback((update) => { setBranchPicks((previous) => selectionSetOf(previous, typeof update === 'function' ? update(previous) : update)); clearPicksExcept('tree') }, [clearPicksExcept])
      const onChangeSelection = useCallback((update) => { setChangeSelection((previous) => selectionSetOf(previous, typeof update === 'function' ? update(previous) : update)); clearPicksExcept('changes') }, [clearPicksExcept])
      const onCommitPicks = useCallback((update) => { setPickedCommits((previous) => selectionSetOf(previous, typeof update === 'function' ? update(previous) : update)); clearPicksExcept('history') }, [clearPicksExcept])
      const [menu, setMenu] = useState(null)
      const [combinedTab, setCombinedTab] = useState('branch')
      /* The header repo/branch switchers need a search box and a branch tree,
         which a plain ContextMenu item list cannot express; they share the
         same anchored surface through its `body` prop. */
      const [picker, setPicker] = useState(null)
      const [dialog, setDialog] = useState(null)
      const [conflictPath, setConflictPath] = useState(null)
      const [tick, setTick] = useState(0)
      const [favTick, setFavTick] = useState(0)
      const [pathFilter, setPathFilter] = useState('')
      const [railConfig, setRailConfig] = useState(readRailConfig)
      const [railTick, setRailTick] = useState(0)
      const [railSettings, setRailSettings] = useState(false)
      const [railBox, setRailBox] = useState({ width: 0, height: 0 })
      const [toasts, setToasts] = useState([])
      /* Load trace: the current phase map lives in a ref (the polling child
         reads it every 500ms), while traceTick makes React repaint when a
         phase starts or settles. */
      const traceRef = useRef(null)
      const [traceTick, setTraceTick] = useState(0)
      const [revealTick, setRevealTick] = useState(0)
      const [revealPending, setRevealPending] = useState(0)
      const revealRootRef = useRef(null)
      const revealVisibleRef = useRef(props.visible === true)

      const cwd = typeof scope.cwd === 'string' && scope.cwd !== '' ? scope.cwd : undefined
      const sessionId = typeof scope.sessionId === 'string' ? scope.sessionId : 'default'
      const base = useMemo(() => ({ cwd: cwd, repoRoot: repoRoot === null ? undefined : repoRoot }), [cwd, repoRoot])
      /* Publish the non-Git checkpoint mode for the native title seat; the
         cleanup releases the old session/workspace key on switch or unmount. */
      useEffect(() => {
        standaloneStore.set(sessionId, cwd, nonGitWorkspace === true)
        return () => { standaloneStore.set(sessionId, cwd, false) }
      }, [sessionId, cwd, nonGitWorkspace])

      /* Layout effect ON PURPOSE: the chrome (compact/columns/stack) and the
         rail capacity derive from these numbers, and a paint-then-correct
         cycle showed up on every seat switch as buttons lighting up one by
         one (v0.13.1 report). Measuring in the commit phase keeps the first
         paint on the final chrome. */
      useMeasureLayoutEffect(() => {
        const element = hostRef.current
        if (element === null) return undefined
        const measure = () => {
          const rect = element.getBoundingClientRect()
          setSize({ width: Math.round(rect.width), height: Math.round(rect.height) })
        }
        measure()
        if (typeof ResizeObserver === 'function') {
          const observer = new ResizeObserver(measure)
          observer.observe(element)
          return () => observer.disconnect()
        }
        window.addEventListener('resize', measure)
        return () => window.removeEventListener('resize', measure)
      }, [])

      // Width decides: a wide container is a three-column workbench even when it is
      // short (the bottom panel is 1500x300 and still wants tree | graph | changes).
      // Only a genuinely tiny container (very narrow or very short) falls back to
      // the compact one-header chrome.
      // Width alone decides WHICH SURFACE this is: the native right sidebar is
      // narrow (< 400) whatever its height, the bottom workbench is wide
      // whatever its height. Height must never select the tall-narrow chrome on
      // its own — v0.1.3 already made that mistake with a height < 330 test (a
      // 1500x300 workbench came out single-column) and v0.3.5 still let
      // height < 200 flip a 1320x180 workbench into the right-sidebar chrome.
      /* The gear always opens the in-panel editor: it is the only surface that
         edits BOTH visibility and order, and rc.1's plugin page cannot show it. */

      /* The immersive conversation seat (v0.14) hands the panel a SQUARE-ish
         box by construction: the conversation column clamps content width
         (~920px) while the seat fills the view's whole height, so the
         bottom-workbench-vs-sidebar ratio (`width >= height * 1.15`) can never
         hold there and the panel would flip to the stacked layout. The seat is
         a tool window — neither a horizontal dock nor a narrow rail — so it
         always takes the columns chrome (compact still wins: a truly narrow
         viewport keeps the single-row layout). */
      const [immersiveSeat, setImmersiveSeat] = useState(false)
      useMeasureLayoutEffect(() => {
        const node = hostRef.current
        const holder = node === null || typeof node.closest !== 'function' ? null : node.closest('.board-conversation-seat[data-immersive="1"]')
        if (gateNestedLoop() === false) return
        setImmersiveSeat(holder !== null)
      })
      const compact = size.width > 0 && size.width < COMPACT_MAX_WIDTH
      const columns = (immersiveSeat === true && compact === false)
        || (!compact && size.width >= COLUMNS_MIN_WIDTH && size.width >= size.height * 1.15)

      /* ---------- draggable panes (issue #5) ---------- */

      // Like the rail, the panes measure the box that actually holds them instead
      // of trusting the root probe: the column chrome keeps a vertical rail
      // beside the body, and the header sits above it.
      useMeasureLayoutEffect(() => {
        const element = bodyRef.current
        if (element === null) { setBodyBox({ width: 0, height: 0 }); return undefined }
        const measure = () => {
          const rect = element.getBoundingClientRect()
          setBodyBox({ width: Math.round(rect.width), height: Math.round(rect.height) })
        }
        measure()
        if (typeof ResizeObserver === 'function') {
          const observer = new ResizeObserver(measure)
          observer.observe(element)
          return () => observer.disconnect()
        }
        window.addEventListener('resize', measure)
        return () => window.removeEventListener('resize', measure)
      }, [])

      const chrome = compact ? 'compact' : columns ? 'columns' : 'stack'
      const measured = bodyBox.width > 0 || bodyBox.height > 0
      const paneBox = measured ? bodyBox : size
      /* The column chrome's dividers are vertical LINES, and the panes they move
         are sized by width; the stacked chromes move heights. One name for that
         switch: it decides the divider's orientation, the inline size, the ratio
         reference and the drag cursor, and getting it half-right is how a height
         drag ends up writing a width. */
      const paneByWidth = PANE_HEIGHT_CHROME[chrome] !== true
      /* What the panes actually measure right now. The clamp needs the real box of
         the pane it is NOT moving: a content-sized pane is usually shorter than
         its own percentage cap, and reserving the cap would block the drag (or
         snap a stored size back on the next render). The markers are data
         attributes rather than class sniffing so the diff pane, nested inside the
         middle pane, is found the same way. */
      const measurePanes = () => {
        const found = {}
        const element = bodyRef.current
        if (element === null) return found
        for (const node of element.querySelectorAll('[data-pane]')) {
          const rect = node.getBoundingClientRect()
          // The diff pane is measured in HEIGHT under every chrome — it is
          // carved out of the middle pane, whose siblings may run sideways.
          const key = node.getAttribute('data-pane')
          found[key] = Math.round(key === 'diff' || paneByWidth === false ? rect.height : rect.width)
        }
        return found
      }
      /* Kept in state, not in a ref: a pane's box changes without the panel
         re-rendering (content arrives, a dock resizes), and the render that
         re-clamps a stored size has to see the same numbers the drag did — a drag
         allowed further than the render allows snaps back under the cursor. The
         bail-out comparison is what keeps this from looping. */
      /* A LAYOUT effect: on mount this runs before the first paint, so the
         fallback layout (paneGeometry's stylesheet/literal defaults) is
         replaced by the live one inside the same frame instead of being
         painted and then jumped a frame later. Painting both is the "height
         animation" on tab switches from issue #16 — two visible layouts ~80px
         apart read as a smooth resize in a low-fps screen recording. Later
         runs still track content arrival; the layout-phase cost is one
         querySelectorAll over the 3-4 panes the post-paint run already paid. */
      /* ---------- measurement loop fuse (issue #17) ---------- */

      /* Every effect below runs on EVERY render and feeds a state update.
         In a steady UI the bail-out comparisons stop the chain, but when the
         realized layout disagrees with the just-measured one — a float pane
         being created/resized on the desktop client hit exactly this — each
         render re-measures a DIFFERENT box, the update nests synchronously
         and React aborts at depth 50 with #185, leaving the pane white
         behind the host's slot boundary. The gate detects that nesting
         directly: runs are counted in a 40 ms window and a nested render
         loop (50 commits inside one task) trips it long before React's
         limit, while legitimate per-event work (a pointermove drag renders
         at most twice in 40 ms) never comes close. Skipping a measurement
         during a pathological burst only freezes the affected number until
         the next window — degraded ratios for a frame, never a white pane. */
      const measureGate = useRef({ n: 0, at: 0 })
      const gateNestedLoop = () => {
        const slot = measureGate.current
        const now = Date.now()
        if (now - slot.at > 40) { slot.at = now; slot.n = 0 }
        slot.n += 1
        return slot.n <= 6
      }

      useMeasureLayoutEffect(() => {
        const found = measurePanes()
        if (gateNestedLoop() === false) return
        setPaneSizes((current) => (samePaneSizes(current, found) ? current : found))
      })
      useEffect(() => {
        const node = hostRef.current
        const holder = node === null || typeof node.closest !== 'function' ? null : node.closest('[data-dockkit-float]')
        const next = holder === null ? null : holder.getAttribute('data-dockkit-float')
        if (gateNestedLoop() === false) return
        setFloatPaneId((current) => (current === next ? current : next))
      })
      const dock = props.dock === undefined ? null : props.dock
      const dockState = dockActionState(dock, floatPaneId)
      const paneLayout = paneGeometry(chrome, paneBox, panes, paneSizes)

      const commitPanes = (next) => {
        panesRef.current = next
        setPanes(next)
      }

      /* The gutter hands back the px it wants; the clamp lives here, and what
         gets stored is the ratio that reproduces it on this container. The live
         measurement is pushed into state alongside the new ratio, so the render
         that follows this gesture clamps with the very same box. */
      const dragPane = (key, rawPx) => {
        const live = measurePanes()
        setPaneSizes((current) => (samePaneSizes(current, live) ? current : live))
        const layout = paneGeometry(chrome, paneBox, panesRef.current, live)
        const limit = layout.limits[key]
        // The diff divides the body HEIGHT in every chrome (see paneGeometry).
        const reference = key === 'diff' ? paneBox.height : (paneByWidth ? paneBox.width : paneBox.height)
        if (limit === undefined || !(reference > 0)) return
        const px = Math.round(Math.min(Math.max(rawPx, limit.min), limit.max))
        commitPanes(withPaneRatio(panesRef.current, layout.bucket, key, px / reference))
      }

      /* One write per gesture (pointerup / keyboard nudge / double-click), not one
         per pointermove. */
      const endPaneDrag = () => {
        setPaneDragging(null)
        writePanes(panesRef.current)
      }

      const resetPane = (key) => {
        commitPanes(withPaneRatio(panesRef.current, paneLayout.bucket, key, null))
        writePanes(panesRef.current)
      }

      const foldTree = (open) => {
        setTreeOpen(open)
        commitPanes({ treeOpen: open, panes: panesRef.current.panes })
        writePanes(panesRef.current)
      }

      /* Only a pane the user actually dragged gets an inline size; everything
         else keeps the stylesheet default (200px tree, 290px changes, the
         percentage caps) — which is also what a double-click returns to. */
      const paneStyle = (key) => {
        const px = paneLayout.overrides[key]
        if (px === undefined) return null
        // The diff always takes its size as a height, in every chrome.
        const vertical = key === 'diff' ? true : paneByWidth === false
        return vertical
          ? { height: px + 'px', maxHeight: px + 'px', boxSizing: 'border-box' }
          : { width: px + 'px', maxWidth: px + 'px', boxSizing: 'border-box' }
      }

      /* A divider is a control, so it only exists when it can actually move
         something: no pane of that key in this chrome, or a window with no travel
         at all, means no element — and therefore no tab stop either (v0.8.0 shipped
         a 0x0 focusable separator in the columns chrome that way). */
      const gutter = (key, side) => {
        const limit = paneLayout.limits[key]
        if (limit === undefined || limit.max <= limit.min) return null
        return E(Gutter, {
        key: 'gutter-' + key,
        t: t,
        nameKey: PANE_NAME_KEYS[key],
        // The diff divider is a horizontal bar in every chrome: it moves a
        // window that lives BELOW it, even where tree/changes are dragged
        // sideways (columns).
        vertical: key === 'diff' ? false : paneByWidth,
        side: side,
        active: paneDragging === key,
        // Now is clamped into [min, max]: an aria window the panel contradicts is
        // worse than no window at all.
        value: Math.min(Math.max(Math.round(paneLayout.effective[key] === undefined ? 0 : paneLayout.effective[key]), limit.min), limit.max),
        min: limit.min,
        max: limit.max,
        onStart: () => setPaneDragging(key),
        onDrag: (px) => dragPane(key, px),
        onEnd: endPaneDrag,
        onReset: () => resetPane(key),
        })
      }

// The action rail measures ITSELF, not the panel: how many buttons fit is a
      // function of the strip that holds them (a 1200x300 workbench and a 300x900
      // sidebar disagree about that). railBox keeps the last measured span; until
      // the first measurement lands, every action is rendered.
      // Layout effect (see the host measure above): the button count derives
      // from this box, and a late measure reads as the rail lighting up late.
      useMeasureLayoutEffect(() => {
        const element = railHostRef.current
        if (element === null) { setRailBox({ width: 0, height: 0 }); return undefined }
        const measure = () => {
          const rect = element.getBoundingClientRect()
          setRailBox({ width: Math.round(rect.width), height: Math.round(rect.height) })
        }
        measure()
        if (typeof ResizeObserver === 'function') {
          const observer = new ResizeObserver(measure)
          observer.observe(element)
          return () => observer.disconnect()
        }
        window.addEventListener('resize', measure)
        return () => window.removeEventListener('resize', measure)
      }, [repoRoot, columns, compact])

      const guard = useCallback(async (work) => {
        busyDepthRef.current += 1
        setBusy(true)
        setError(null)
        setErrorCode(null)
        try {
          return await work()
        } catch (caught) {
          const failure = caught instanceof Error ? caught : new Error(String(caught))
          setError(failure.message)
          setErrorCode(typeof failure.code === 'string' ? failure.code : null)
          return undefined
        } finally {
          /* Nested guards are real (a second refresh can land on top of the
             first); clearing the badge when the FIRST one settles made it
             blink while the second was still working. Only the last one turns
             it off. */
          busyDepthRef.current = Math.max(0, busyDepthRef.current - 1)
          if (busyDepthRef.current === 0) setBusy(false)
        }
      }, [])
      /* ---- load trace (slow-load diagnostics) ----
         beginTrace returns the trace object so every settlement can prove it
         still owns the current trace; a newer refresh must not have an older
         request's finally mark it done. */
      const beginTrace = useCallback((kind, withFetch) => {
        const names = kind === 'repos'
          ? ['repos']
          : withFetch === true
            ? ['fetch', 'summary', 'stats', 'branches', 'log']
            : ['summary', 'stats', 'branches', 'log']
        const phases = {}
        for (const name of names) phases[name] = { state: 'waiting', startedAt: undefined, endedAt: undefined }
        const trace = { kind: kind, withFetch: withFetch === true, startedAt: Date.now(), phases: phases, done: false }
        traceRef.current = trace
        setTraceTick((value) => value + 1)
        return trace
      }, [])
      const tracePhase = useCallback((trace, name, state) => {
        if (traceRef.current !== trace) return
        const phase = trace.phases[name]
        if (phase === undefined || phase.state === state) return
        const at = Date.now()
        if (state === 'active') phase.startedAt = at
        if (state === 'done' || state === 'error' || state === 'skipped') phase.endedAt = at
        phase.state = state
        setTraceTick((value) => value + 1)
      }, [])
      const endTrace = useCallback((trace) => {
        if (traceRef.current !== trace) return
        const at = Date.now()
        for (const phase of Object.values(trace.phases)) {
          if (phase.state === 'waiting') phase.state = 'skipped'
          else if (phase.state === 'active') { phase.state = 'done'; phase.endedAt = at }
        }
        trace.done = true
        trace.endedAt = at
        setTraceTick((value) => value + 1)
      }, [])

      const favorites = useMemo(() => (repoRoot === null ? [] : readFavorites(repoRoot)), [repoRoot, favTick])
      const toggleFavoriteBranch = useCallback((name) => {
        if (repoRoot === null || name === '') return
        toggleFavorite(repoRoot, name)
        setFavTick((value) => value + 1)
      }, [repoRoot])

      useEffect(() => {
        /* No workspace attached: there is nothing to scan, so land the empty
           result straight away instead of leaving repoState null (which reads
           as "still loading" and would spin forever). */
        if (cwd === undefined) { setRepoState({ repos: [], isRepo: false }); setRepoScanBusy(false); return undefined }
        let cancelled = false
        /* First-paint cache: a session switch through the same workspace
           reuses the previous discovery synchronously (repo bar and pick land
           with the first paint), then the background scan re-proves it. */
        const apply = (data, cachedPick) => {
          setRepoState(data)
          const paths = data.repos.map((repo) => repo.path)
          const remembered = readRememberedRepo(sessionId)
          let pick = null
          if (remembered !== undefined && paths.indexOf(remembered) >= 0) pick = remembered
          else if (cachedPick !== undefined && paths.indexOf(cachedPick) >= 0) pick = cachedPick
          else {
            const workspace = workspaceRepoOf(data)
            if (workspace !== null) pick = workspace
            else if (paths.length > 0) pick = paths[0]
          }
          repoRootRef.current = pick
          setRepoRoot(pick)
          rememberPaintRoot(cwd, pick)
          return pick
        }
        const cached = readPaintRepos(cwd)
        if (cached !== undefined) apply(cached, readPaintRoot(cwd))
        /* A cache hit paints the picker at once, so the background re-scan is
           not a user-visible wait and does not open a trace. A cold scan does:
           it is the first thing between an empty panel and a repository. */
        const trace = cached === undefined ? beginTrace('repos', false) : null
        void (async () => {
          try {
            const data = await request('repos', { cwd: cwd, extraPaths: readManualRepos(sessionId) })
            if (cancelled) return
            writePaintRepos(cwd, data)
            apply(data, readPaintRoot(cwd))
          } catch (caught) {
            if (!cancelled) { setErrorCode(null); setError(caught instanceof Error ? caught.message : String(caught)) }
          } finally {
            if (!cancelled) setRepoScanBusy(false)
            if (trace !== null) endTrace(trace)
          }
        })()
        return () => { cancelled = true }
      }, [cwd, sessionId, tick, beginTrace, endTrace])

      /* Changes view state, lifted out of ChangesPanel so the "..." menu (a
         rail action, invariant 14) can drive the same groupBy and the sort
         order it introduces — one source of truth, wherever the click came
         from. sortKey 'git' keeps git's own status order. */
      /* Both the panel and the ⋯ menu write through this wrapper, so the
         choice survives a remount (the menu used to be the only writer that
         did not persist, and a repo/session switch silently reset it). */
      const [groupBy, setGroupByState] = useState(readChangesGroupBy)
      const setGroupBy = useCallback((value) => {
        setGroupByState(value)
        rememberChangesGroupBy(value)
      }, [])
      const [sortKey, setSortKey] = useState('git')
      /* The Git-output drawer (VS Code showOutput): null = closed, an array =
         the entries it currently shows. Opened on demand, refreshed by hand or
         by reopening — it is a debugging view, not a live stream. */
      const [gitOutput, setGitOutput] = useState(null)
      const openGitOutput = useCallback(async () => {
        try {
          const data = await request('gitLogs', {})
          setGitOutput(Array.isArray(data.entries) ? data.entries : [])
        } catch (caught) {
          setErrorCode(null)
          setError(caught instanceof Error ? caught.message : String(caught))
        }
      }, [request])


      /* Phase-two merge (issue #11): fold the [path, additions, deletions,
         binary] rows from the `stats` method into a deferred summary. Pure and
         immutable — untouched rows keep their object reference so the memoised
         ChangeRow skips them, and a group with no numeric change keeps its
         array reference so React reconciles nothing. Declared before use
         (hooks dependency TDZ rule). */
      const applyStats = (data, statsPayload) => {
        if (data === null || typeof data !== 'object' || statsPayload === null || typeof statsPayload !== 'object') return data
        const build = (entries, rows) => {
          if (Array.isArray(entries) !== true || entries.length === 0 || Array.isArray(rows) !== true) return entries
          const map = new Map()
          for (const row of rows) {
            if (Array.isArray(row) === true && row.length >= 4 && typeof row[0] === 'string') {
              map.set(row[0], { additions: row[1] | 0, deletions: row[2] | 0, binary: row[3] === true })
            }
          }
          let touched = false
          const next = entries.map((entry) => {
            const stat = map.get(entry.path)
            if (stat === undefined) {
              if (entry.additions === 0 && entry.deletions === 0 && entry.binary !== true) return entry
              touched = true
              return Object.assign({}, entry, { additions: 0, deletions: 0, binary: false })
            }
            if (entry.additions === stat.additions && entry.deletions === stat.deletions && entry.binary === stat.binary) return entry
            touched = true
            return Object.assign({}, entry, stat)
          })
          return touched ? next : entries
        }
        const changes = data.changes
        const staged = build(changes.staged, statsPayload.staged)
        const unstaged = build(changes.unstaged, statsPayload.unstaged)
        if (staged === changes.staged && unstaged === changes.unstaged) return data
        return Object.assign({}, data, {
          statsDeferred: false,
          changes: Object.assign({}, changes, { staged: staged, unstaged: unstaged }),
        })
      }

      const summarySeqRef = useRef(0)
      const branchesSeqRef = useRef(0)
      const commitsSeqRef = useRef(0)

      const loadSummary = useCallback(async (onPhase) => {
        /* Two-phase (issue #11): the rows land first (`stats: false` skips the
           two numstat passes), then the +/- numbers merge in behind them. The
           panel is usable the moment the rows arrive; the numbers are exact
           when they arrive — nothing is approximated or dropped. `onPhase`
           is optional: the slow-load trace uses it, the 12s poll does not. */
        const seq = summarySeqRef.current + 1
        summarySeqRef.current = seq
        const phase = typeof onPhase === 'function' ? onPhase : null
        let summaryDone = false
        if (phase !== null) phase('summary', 'active')
        try {
          const data = await request('summary', Object.assign({}, base, { ignored: showIgnored, stats: false }))
          if (summarySeqRef.current !== seq) return data
          setSummary(data)
          summaryDone = true
          if (phase !== null) phase('summary', 'done')
          if (data.statsDeferred === true) {
            if (phase !== null) phase('stats', 'active')
            const merged = applyStats(data, await request('stats', base))
            if (summarySeqRef.current !== seq) return merged
            setSummary(merged)
            if (phase !== null) phase('stats', 'done')
            return merged
          }
          if (phase !== null) phase('stats', 'skipped')
          return data
        } catch (caught) {
          if (phase !== null && summarySeqRef.current === seq) {
            phase(summaryDone ? 'stats' : 'summary', 'error')
            if (!summaryDone) phase('stats', 'skipped')
          }
          throw caught
        }
      }, [base, showIgnored])

      const loadBranches = useCallback(async () => {
        const seq = branchesSeqRef.current + 1
        branchesSeqRef.current = seq
        const data = await request('branches', base)
        if (branchesSeqRef.current !== seq) return data
        setBranches(data)
        remoteReadyRef.current = data !== null && Array.isArray(data.remotes) && data.remotes.length > 0
        return data
      }, [base])

      /* ---- branch browsing (v0.19.3, IDEA-style) ----
         Double-clicking a tree branch no longer checks it out: it walks THAT
         branch's log (browseRev = '' keeps the HEAD view). The LAST browsed
         branch is remembered, so 2-then-1 lands 1's list on the merge commit
         that carried 2 into 1 ('merge-point') — 1's newer commits stay one
         wheel-scroll away, nothing is truncated. */
      const [browseRev, setBrowseRev] = useState('')
      const [mergeAnchor, setMergeAnchor] = useState(null)
      const lastBrowseRef = useRef(null)
      const loadCommits = useCallback(async (skip, overridePath) => {
        const seq = commitsSeqRef.current + 1
        commitsSeqRef.current = seq
        const activePath = overridePath === undefined ? pathFilter : overridePath
        const payload = Object.assign({}, base, { skip: skip === undefined ? 0 : skip, limit: 120 })
        /* '*' is the "all branches" scope (issue #25): the host turns it into
           --branches --remotes, so an unrelated/ahead branch's commits are part
           of the log instead of being filtered out after the fact. */
        if (browseRev === '*') payload.allBranches = true
        else if (browseRev !== '') payload.rev = browseRev
        if (activePath !== undefined && activePath !== '') payload.path = activePath
        const data = await request('log', payload)
        if (commitsSeqRef.current !== seq) return data
        setCommits((previous) => (skip === undefined || skip === 0 ? data.commits : previous.concat(data.commits)))
        setHasMore(data.hasMore)
        setCommitsLoaded(true)
        return data
      }, [base, pathFilter, browseRev])

      /* `fetchRemote` turns the refresh into what the rail button means: "see
         whether the remote has anything new to pull" — a `git fetch --prune`
         runs first so ahead/behind land with the fresh summary. Only the
         MANUAL refresh passes it: the network call is the slow part, so the
         automatic refreshes (12s poll, post-action, mount) stay off it, and a
         failed fetch degrades silently — a refresh must not turn into an
         error banner just because the network is down. While it runs the rail
         icon spins: fetching is allowed to take a moment, and the spin says
         the wait is real while blocking a second click. */
      /* Declared before refresh (hooks dep TDZ rule): the manual refresh
         fetches only when a remote exists. */
      const remoteReady = branches !== null && Array.isArray(branches.remotes) && branches.remotes.length > 0
      const [refreshSpinning, setRefreshSpinning] = useState(false)
      /* Fold state of the per-directory groups, lifted from ChangesPanel so the
         ⋯ menu's 展开全部/折叠全部 entries drive the same map the folder
         headers toggle. */
      const [foldedDirs, setFoldedDirs] = useState({})
      /* Last-seen "HEAD hash|branch" signature, from the poll summaries
         (v0.18.7). A ref, not state: a change triggers a data reload, not a
         render. null until the first poll tick records the baseline. */
      const headRef = useRef(null)
      const refresh = useCallback(async (opts) => {
        if (repoRoot === null) return
        const withFetch = opts !== null && typeof opts === 'object' && opts.fetchRemote === true && remoteReadyRef.current === true
        const traced = opts !== null && typeof opts === 'object' && opts.trace === true
        const trace = traced ? beginTrace('refresh', withFetch) : null
        const phase = trace === null ? null : (name, state) => { tracePhase(trace, name, state) }
        if (withFetch === true) setRefreshSpinning(true)
        try {
          await guard(async () => {
            if (withFetch === true) {
              if (phase !== null) phase('fetch', 'active')
              try { await request('fetch', Object.assign({}, base, { prune: true })) } catch (error) { void error } finally { if (phase !== null) phase('fetch', 'done') }
            }
            /* Start branches and history in the same tick as summary; each
               wrapper settles only its own segment, so one slow arm leaves
               the others green and names the one still running. */
            const branchesWork = (async () => {
              if (phase !== null) phase('branches', 'active')
              try { return await loadBranches() } finally { if (phase !== null) phase('branches', 'done') }
            })()
            const commitsWork = (async () => {
              if (phase !== null) phase('log', 'active')
              try { return await loadCommits(0) } finally { if (phase !== null) phase('log', 'done') }
            })()
            const [summaryData, branchesData, page] = await Promise.all([loadSummary(phase), branchesWork, commitsWork])
            /* Keep the poll's HEAD signature in step (v0.18.7): after an
               in-panel commit/checkout the next tick must not re-pull
               branches + history all over again. */
            if (summaryData !== null && typeof summaryData === 'object' && typeof summaryData.head === 'string') {
              headRef.current = summaryData.head + '|' + (summaryData.branch === undefined ? '' : summaryData.branch)
            }
            /* The write side of the first-paint cache: exactly the FIRST page
               (a paged fetch never reaches this path), replaced on every
               refresh — the auto-refresh included — so a session switch through
               the same workspace seeds fresh data, not the mount-time
               snapshot. A branch-browsing page (browseRev) must not evict the
               HEAD page: the next mount opens on HEAD and would otherwise be
               seeded with another branch's log. */
            if (browseRev === '') writePaintPage(repoRoot, { summary: summaryData, branches: branchesData, commits: page.commits, hasMore: page.hasMore })
          })
        } finally {
          if (trace !== null) endTrace(trace)
          if (withFetch === true) setRefreshSpinning(false)
        }
      }, [guard, loadSummary, loadBranches, loadCommits, repoRoot, base, browseRev, beginTrace, tracePhase, endTrace])

      /* Double-click a branch (or the HEAD row): browse its history. The merge
         anchor comes from the PREVIOUSLY browsed branch — 'merge-point' finds
         the newest merge that carried it into the one now opened, and the
         history list scrolls there once (null = no relationship, top). */
      const browseBranch = useCallback(async (entry) => {
        const name = String(entry.name)
        const previous = lastBrowseRef.current
        if (previous === name) return
        lastBrowseRef.current = name
        setMergeAnchor(null)
        setBrowseRev(name)
        if (previous !== null) {
          try {
            const data = await request('merge-point', Object.assign({}, base, { from: previous, to: name }))
            if (data !== null && typeof data === 'object' && typeof data.hash === 'string' && data.hash !== '') setMergeAnchor(data.hash)
          } catch (error) { void error }
        }
      }, [base, request])
      /* The history scope control: '' = HEAD, '*' = every branch + remote,
         anything else = that branch. Changing it is a fresh view, not a filter
         over the rows already loaded, so the merge anchor from a previous
         double-click no longer applies either. */
      const setHistoryScope = useCallback((value) => {
        lastBrowseRef.current = null
        setMergeAnchor(null)
        setBrowseRev(typeof value === 'string' ? value : '')
      }, [])
      /* A repository switch forgets the browsing context entirely. */
      useEffect(() => {
        lastBrowseRef.current = null
        setBrowseRev('')
        setMergeAnchor(null)
      }, [repoRoot])

      useEffect(() => {
        if (repoRoot === null) return undefined
        /* First-paint cache: seed the first page synchronously so a session
           switch through the same workspace paints the full chrome (rail,
           branch bar, history) at once instead of re-growing it piece by
           piece; the refresh below re-proves every field right after. Only a
           cold mount seeds — a later effect run (tick / repo switch) must not
           roll live state back to a stale snapshot. */
        const cachedPage = readPaintPage(repoRoot)
        if (cachedPage !== undefined) {
          /* Field-wise: a pill may have painted only its summary (the pill
             merges its own two fields alone), so branches/commits can be
             absent from the page. Seeding undefined into state would crash
             the branch-tree render (undefined.remotes) — skip that field
             and let refresh() fetch it as usual. */
          if (summary === null && cachedPage.summary !== undefined) setSummary(cachedPage.summary)
          if (branches === null && cachedPage.branches !== undefined) {
            setBranches(cachedPage.branches)
            remoteReadyRef.current = cachedPage.branches !== null && Array.isArray(cachedPage.branches.remotes) && cachedPage.branches.remotes.length > 0
          }
          if (commits.length === 0 && Array.isArray(cachedPage.commits)) {
            setCommits(cachedPage.commits)
            setHasMore(cachedPage.hasMore === true)
            /* A seeded page IS an answer: the log has been read before, so an
               empty repository stays empty instead of promising a read. */
            setCommitsLoaded(true)
          }
        }
        void refresh({ trace: true })
        return undefined
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [repoRoot, refresh, tick])

      useEffect(() => {
        if (props.visible !== true || repoRoot === null) return undefined
        /* In-flight gate (issue #11): a summary over a tree with thousands of
           changes can outlast AUTO_REFRESH_MS, and re-entering just piles
           queued scans behind the repo lock (the interval deliberately does
           not run through `guard` — a background refresh must not flash the
           busy UI). Skip while the previous round is still running; the next
           tick re-checks. */
        let inFlight = false
        const timer = setInterval(() => {
          if (typeof document !== 'undefined' && document.hidden === true) return
          if (inFlight === true) return
          inFlight = true
          void (async () => {
            try {
              const data = await loadSummary()
              /* v0.18.7: the poll used to be summary-only, so commits and
                 checkouts made OUTSIDE the panel (terminal, another tool)
                 never reached the history and branch lists until a manual
                 refresh. Each summary now carries HEAD + branch; when that
                 signature moves, re-pull branches + history. The panel's own
                 actions already refresh everything through run() → refresh()
                 (which also re-records the signature), so this stays quiet
                 for in-panel work. The null baseline (first tick) only
                 records — the mount refresh already pulled everything. */
              const sig = data !== null && typeof data === 'object' && typeof data.head === 'string'
                ? data.head + '|' + (data.branch === undefined ? '' : data.branch)
                : null
              if (sig !== null && headRef.current !== null && sig !== headRef.current) {
                await Promise.all([loadBranches(), loadCommits(0)])
              }
              if (sig !== null) headRef.current = sig
            } catch (error) { void error } finally { inFlight = false }
          })()
        }, AUTO_REFRESH_MS)
        return () => clearInterval(timer)
      }, [props.visible, repoRoot, loadSummary, loadBranches, loadCommits])

      const run = useCallback(async (method, payload) => {
        const result = await guard(() => request(method, Object.assign({}, base, payload)))
        /* A failed pull/push still changes repository state (merge conflicts,
           or a merge that landed before the push was rejected), so refresh on
           those failures too — otherwise the Changes list hides the conflict
           files the banner is asking the user to resolve. */
        if (result !== undefined || method === 'pull' || method === 'push' || method === 'conflictContinue' || method === 'conflictAbort') {
          await refresh()
          /* v0.21.2: the composer pill is a separate tree; without this it only
             learned about an in-panel checkout/commit at the next 30s poll. The
             panel's own watcher skips source 'panel' (refresh already ran). */
          if (repoRoot !== null) notifyBranchSwitched(sessionId, repoRoot, 'panel')
        }
        return result
      }, [base, guard, refresh, sessionId, repoRoot])

      /* Issue #25: one merge verb, four intents. --no-commit alone is refused by
         git when the merge could fast-forward, so that mode always carries
         --no-ff; the pair leaves MERGE_HEAD behind for review, which the
         "Abort merge" entry in the more menu (mergeAbort) backs out of. */
      const mergeWithMode = useCallback((branch, mode) => {
        const payload = { branch: branch }
        if (mode === 'noFf') payload.noFf = true
        else if (mode === 'squash') payload.squash = true
        else if (mode === 'noCommit') { payload.noFf = true; payload.noCommit = true }
        void run('merge', payload)
      }, [run])

      const pickRepo = useCallback((path) => {
        /* Write the ref BEFORE the shared write below: rememberRepoShared calls
           the watchers synchronously, and they compare against this ref. If it
           still held the old root, the panel's own watcher would pick the same
           repository again, recursively. */
        repoRootRef.current = path
        setRepoRoot(path)
        /* Shared write: the composer status pill watches this store and
           follows, so both seats always name the same repository. */
        rememberRepoShared(sessionId, path)
        setSummary(null)
        setBranches(null)
        remoteReadyRef.current = false
        setCommits([])
        /* A different repository starts unread again (issue #33): its log has
           not answered yet, so the empty list must say "reading", not "no
           commits" — the old repository's answer does not carry over. */
        setCommitsLoaded(false)
        /* The signature is per-repo: force a fresh baseline for the new one
           so the first poll tick doesn't mistake the repo switch for an
           outside HEAD move. */
        headRef.current = null
        setDetail(null)
        setSelectedHash(null)
        setConflictPath(null)
        resetDiff()
        setView('history')
        setSplitTab('history')
        setPathFilter('')
      }, [sessionId, resetDiff])

      /* “Open another repository…” resolves the typed path host-side, then
         joins the row to the current discovery so the selectors and the
         remembered-manual list both know it. The host has already validated
         the path; a bad one rejects and stays as an inline picker error. */
      const openManualRepo = useCallback(async (path) => {
        const result = await request('openRepo', { path: path })
        const row = result !== null && typeof result === 'object' ? result.repo : null
        if (row === null || typeof row.path !== 'string' || row.path === '') throw new Error('the host did not return a repository')
        setRepoState((state) => {
          if (state === null || !Array.isArray(state.repos)) return state
          const rest = state.repos.filter((entry) => entry.path !== row.path)
          return Object.assign({}, state, { repos: rest.concat([row]) })
        })
        rememberManualRepo(sessionId, row.path)
        pickRepo(row.path)
        setPicker(null)
        return row
      }, [sessionId, pickRepo])

      /* The composer status pill and this panel are separate trees; when the
         pill (or any other seat) switches the repository or the branch, this
         subscription lands the same selection here — pickRepo for a repo move
         (full state reset, same as an in-panel pick), refresh() for a branch
         move (the panel's own post-action path). Declared AFTER pickRepo and
         refresh: hooks dependency arrays evaluate during render (invariant 12). */
      useEffect(() => {
        const onRepo = (sid, root) => {
          if (sid !== sessionId || typeof root !== 'string' || root === '') return
          /* Compare through the ref, not a state updater: pickRepo writes the
             shared store synchronously, and a side effect inside an updater
             re-enters this watcher on every React render. */
          if (repoRootRef.current === root) return
          pickRepo(root)
        }
        const onBranch = (sid, root, source) => {
          if (sid !== sessionId || source === 'panel') return
          if (repoRoot === null || root !== repoRoot) return
          void refresh()
        }
        composerRepoWatchers.add(onRepo)
        composerBranchWatchers.add(onBranch)
        return () => {
          composerRepoWatchers.delete(onRepo)
          composerBranchWatchers.delete(onBranch)
        }
      }, [sessionId, repoRoot, pickRepo, refresh])

      useEffect(() => {
        const watcher = () => { setRevealTick((value) => value + 1) }
        panelRevealWatchers.add(watcher)
        return () => { panelRevealWatchers.delete(watcher) }
      }, [])

      useEffect(() => {
        const seat = { sessionId: sessionId, visible: () => revealVisibleRef.current === true }
        panelSeats.add(seat)
        return () => { panelSeats.delete(seat) }
      }, [sessionId])
      useEffect(() => { revealVisibleRef.current = props.visible === true }, [props.visible])

      useEffect(() => {
        if (props.visible !== true) return
        const request = takePanelReveal(sessionId)
        if (request !== null) {
          revealRootRef.current = request.repoRoot
          setView('history')
          if (request.repoRoot !== repoRoot) { pickRepo(request.repoRoot); return }
        }
        if (revealRootRef.current === null || revealRootRef.current !== repoRoot) return
        setRevealPending((value) => value + 1)
      }, [revealTick, props.visible, sessionId, repoRoot, pickRepo])

      const openDiff = useCallback(async (seed) => {
        const key = JSON.stringify([base, seed])
        const now = Date.now()
        if (key === diffLast.current.key && now - diffLast.current.at < 400) return
        diffLast.current = { key: key, at: now }
        const run = diffSeq.current + 1
        diffSeq.current = run
        setPatchLoading(true)
        setPatch('')
        try {
          const data = await request('diff', Object.assign({}, base, seed))
          if (diffSeq.current !== run) return
          setPatch(data.patch)
        } catch (caught) {
          if (diffSeq.current !== run) return
          setErrorCode(null)
          setError(caught instanceof Error ? caught.message : String(caught))
        } finally {
          if (diffSeq.current === run) setPatchLoading(false)
        }
      }, [base])

      /* ---------- external diff preview (user request, 2026-10-08) ---------- */
      /* 「点击文件预览」不再内嵌:预览交给 better-sidebar 内置的 diff tab
         (type 'diff',Hidden 内置页,DiffTab 自己经它自家 git 通道拉 patch,
         我们只递引用)。placement 跟随点击发生的容器——底部工作台里点开在
         底部、右栏里点开在右栏,走底座的官方 onOpenDiff 交接(props 注入,
         placement 由底座 store 决定);主对话区座位与原生座位没有该通道,
         直接 betterSidebar.openTab 定向右栏(target: 'right')。两通道皆
         不可用(无底座 / 老底座)→ 返回 false,调用方落回内嵌 diff 窗。
         ref 的 worktree + repoRoot 都填本面板的仓库根:DiffTab 的加载器把
         repoRoot 并进它自己的 git 调用,多仓库工作区不会落错仓库。 */
      const previewDiff = useCallback((seed) => {
        if (repoRoot === null) return false
        /* Placement decides the door (issue #28): 'inline' keeps the click in
           the panel's own pane — and its split / wrap controls — by refusing
           here, so the caller's inline leg runs. 'dock' asks the seat channel
           first; 'sidebar' skips it and aims at the right dock. */
        const placement = diffPlacementOf()
        if (placement === 'inline') return false
        const commitHash = seed.hash !== undefined && seed.hash !== null ? String(seed.hash) : null
        const ref = commitHash !== null
          ? { kind: 'commit', hash: commitHash.slice(0, 7), hashFull: commitHash, subject: seed.subject || '', worktree: repoRoot, repoRoot: repoRoot }
          : { kind: 'worktree', path: seed.path, staged: seed.staged === true, untracked: seed.untracked === true ? true : undefined, worktree: repoRoot, repoRoot: repoRoot }
        const title = commitHash !== null
          ? commitHash.slice(0, 7) + (seed.subject ? ' ' + seed.subject : '')
          : baseName(String(seed.path))
        const id = commitHash !== null
          ? 'diff:c:' + encodeURIComponent(repoRoot) + ':' + commitHash
          : 'diff:w:' + encodeURIComponent(repoRoot) + ':' + (seed.staged === true ? 's' : 'u') + ':' + seed.path
        const tab = { id: id, type: 'diff', title: title, diff: ref }
        /* 'dock' means the BOTTOM workbench, and only the seat that owns one
           hands out openDiffExternal. Trying it under 'sidebar' would let the
           base's own placement decide, which is exactly what the user just
           answered in the settings card. */
        if (placement === 'dock' && typeof props.openDiffExternal === 'function') {
          try {
            props.openDiffExternal(tab)
            return true
          } catch (error) { void error }
        }
        /* Conversation seat / native seat: aim at the right sidebar. The
           capability gate keeps an older base (pre-targetedOpen) from
           receiving a field it cannot place; any refusal falls through to
           the inline pane below. */
        let betterSidebar = undefined
        try { betterSidebar = props.ctx === undefined || props.ctx === null ? undefined : props.ctx.get('betterSidebar') } catch (error) { void error }
        if (betterSidebar !== undefined && betterSidebar !== null && typeof betterSidebar.openTab === 'function') {
          if (betterSidebarTargets(betterSidebar) === true) {
            try {
              const scopeObject = scope || {}
              betterSidebar.openTab({ type: 'diff', title: title, id: id, diff: ref, target: 'right' }, { sessionId: scopeObject.sessionId, cwd: scopeObject.cwd })
              return true
            } catch (error) { void error }
          }
        }
        /* Native preview tab: the base is absent (or too old), so the plugin's
           OWN second native right-sidebar type takes the preview. The seed
           carries cwd (the route requires it) + repoRoot (skips the rev-parse);
           the tab is a singleton per pane — a second click re-seeds it in
           place instead of stacking tabs. */
        let sidebarRight = undefined
        try { sidebarRight = props.ctx === undefined || props.ctx === null ? undefined : props.ctx.get('sidebarRight') } catch (error) { void error }
        if (sidebarRight !== undefined && sidebarRight !== null && typeof sidebarRight.openTab === 'function') {
          try {
            const scopeObject = scope || {}
            previewStore.set(commitHash !== null
              ? { hash: commitHash, subject: seed.subject || '', path: seed.path !== undefined && seed.path !== null ? seed.path : '', cwd: scopeObject.cwd, repoRoot: repoRoot, sessionId: scopeObject.sessionId }
              : { path: seed.path, staged: seed.staged === true, untracked: seed.untracked === true ? true : undefined, cwd: scopeObject.cwd, repoRoot: repoRoot, sessionId: scopeObject.sessionId })
            sidebarRight.openTab(NATIVE_PREVIEW_KIND)
            return true
          } catch (error) { void error }
        }
        return false
      }, [repoRoot, scope, props.openDiffExternal, props.ctx])

      /* The one diff verb every surface calls (row click, row menu, detail
         file menu, working-diff shortcut): external first, inline fallback. */
      const showDiff = useCallback((seed) => {
        if (previewDiff(seed) === true) return
        /* The pane header names the file; its close button clears the selection
           again, so the inline path owns selectedPath here too. */
        setSelectedPath(seed.path === undefined ? null : seed.path)
        setDiffPath(seed.path === undefined || seed.path === null ? null : seed.path)
        /* Stacked chromes: the diff lives in a tab, so opening a file shows it.
           The worktree list shares that main window, so an inline diff also
           leaves the worktree tab for history (the diff sits beside history in
           columns, and in its own tab above it in stack/compact). */
        setSplitTab('diff')
        setView((current) => current === 'worktrees' ? 'history' : current)
        if (seed.hash !== undefined && seed.hash !== null) {
          setDiffContext({ kind: 'commit', hash: seed.hash, subject: seed.subject || '' })
          void openDiff({ hash: seed.hash, path: seed.path })
          return
        }
        setDiffContext({ kind: 'worktree', staged: seed.staged === true, untracked: seed.untracked === true })
        void openDiff({ path: seed.path, staged: seed.staged === true, untracked: seed.untracked === true })
      }, [previewDiff, openDiff])

      /* Inline pane → right sidebar (issue #28): keep the inline pane and add a
         second view of the same diff. better-sidebar's DiffTab handles a
         worktree ref with its path; a commit ref there is whole-commit only, so
         a commit FILE goes through the native preview tab (hash + path) first.
         Both open a tab; neither touches the inline selection. */
      const openDiffInSidebar = useCallback(() => {
        if (repoRoot === null || diffContext === null || diffContext.kind === 'checkpoint') return
        const target = diffTargetOf(repoRoot, diffContext.kind === 'commit'
          ? { hash: diffContext.hash, subject: diffContext.subject, path: diffPath }
          : { path: diffPath, staged: diffContext.staged === true, untracked: diffContext.untracked === true })
        if (target === null) return
        const services = sidebarServicesOf(props.ctx)
        const scopeObject = scope === undefined || scope === null ? {} : scope
        const openNative = () => {
          const sidebarRight = services.sidebarRight
          if (sidebarRight === undefined || sidebarRight === null || typeof sidebarRight.openTab !== 'function') return false
          try {
            previewStore.set(nativePreviewSeedOf(target, scopeObject))
            sidebarRight.openTab(NATIVE_PREVIEW_KIND)
            return true
          } catch (error) { void error; return false }
        }
        const openBetter = () => {
          if (betterSidebarTargets(services.betterSidebar) !== true) return false
          try {
            services.betterSidebar.openTab({
              type: 'diff',
              /* One right-dock diff page per session (better-sidebar's native
                 type is not a multiple-tab kind), so the page is reused and
                 only its body follows the latest target. A file-specific title
                 would be captured once and then name the previous file while
                 the body shows the new one; the generic label is true for
                 every target and the pane itself names the path. */
              title: t('diff.codeLabel'),
              id: target.id,
              diff: target.ref,
              target: 'right',
            }, { sessionId: scopeObject.sessionId, cwd: scopeObject.cwd })
            return true
          } catch (error) { void error; return false }
        }
        /* A commit file must keep its path: better-sidebar's diff ref has no
           file slot, so the native tab is the only exact target. Worktree files
           are exact in both, and better-sidebar's diff surface is richer. */
        const opened = target.commitHash !== null && target.path !== ''
          ? (openNative() || openBetter())
          : (openBetter() || openNative())
        if (opened !== true) setNote(t('diff.sidebar.failed'))
      }, [repoRoot, diffContext, diffPath, props.ctx, scope, setNote, t])

      const selectCommit = useCallback(async (commit) => {
        setSelectedHash(commit.hash)
        setSelectedPath(null)
        resetDiff()
        setView('detail')
        setDetail(null)
        try {
          setDetail(await request('commitDetail', Object.assign({}, base, { hash: commit.hash })))
        } catch (caught) {
          setErrorCode(null)
          setError(caught instanceof Error ? caught.message : String(caught))
        }
      }, [base, resetDiff])

      /* Issue #43: the commit detail is a drawer over the history list, not a
         replacement view. Closing it must not remount HistoryList — its text /
         author / branch / date filters, sort order and scroll offset are local
         state, so keeping the list mounted is what preserves them. */
      const closeDetail = useCallback(() => {
        setView('history')
        setSelectedPath(null)
        resetDiff()
      }, [resetDiff])

      const checkout = useCallback(async (entry) => {
        if (entry.tag === true) { void run('checkout', { branch: entry.name }); return }
        if (entry.remote === true) { void run('checkout', { branch: entry.name.slice(entry.name.indexOf('/') + 1) }); return }
        void run('checkout', { branch: entry.name })
      }, [run])

      const compareWith = useCallback(async (baseRef, headRef) => {
        const data = await run('compare', { base: baseRef, head: headRef })
        if (data === undefined) return
        setNote(baseRef + ' ... ' + headRef + ' · ' + String(data.files.length) + ' files / ' + String(data.commits.length) + ' commits')
      }, [run])

      /* Menu anchors are stored as offsets inside the panel, not as viewport
         coordinates: the bottom workbench is a containing block for fixed
         descendants (contain: layout), so viewport coordinates would place the
         menu outside the panel. See ContextMenu. */
      // A merge / rebase / cherry-pick / revert / bisect that has not finished yet
      // makes branch-level actions dangerous: git refuses most of them anyway, so
      // the panel greys them out and says why instead of letting them fail.
      const operation = summary === null || summary.operation === undefined ? null : summary.operation
      const blocked = operation !== null

      const openMenuAt = useCallback((event, items) => {
        const element = hostRef.current
        const rect = element === null ? null : element.getBoundingClientRect()
        setPicker(null)
        setMenu({
          x: event.clientX - (rect === null ? 0 : rect.left),
          y: event.clientY - (rect === null ? 0 : rect.top),
          boundsWidth: rect === null ? 0 : Math.round(rect.width),
          boundsHeight: rect === null ? 0 : Math.round(rect.height),
          items: items,
        })
      }, [])

      /* Same anchor math as openMenuAt, but the body is a SearchPicker instead
         of a fixed item list. Keeping it separate means the generic context
         menus do not grow search state they never use. */
      const openPickerAt = useCallback((event, kind) => {
        const element = hostRef.current
        const rect = element === null ? null : element.getBoundingClientRect()
        setMenu(null)
        setPicker({
          kind: kind,
          x: event.clientX - (rect === null ? 0 : rect.left),
          y: event.clientY - (rect === null ? 0 : rect.top),
          boundsWidth: rect === null ? 0 : Math.round(rect.width),
          boundsHeight: rect === null ? 0 : Math.round(rect.height),
        })
      }, [])

      /* ---------- toast plumbing ---------- */
      /* Declared BEFORE the context menus on purpose: the send-to-chat bindings
         and every menu builder close over pushToast, and a hooks dependency
         array is evaluated during render (invariant 12) — the plumbing has to
         exist by the time those arrays are evaluated. */
      const toastTimers = useRef([])
      const toastSeq = useRef(0)

      useEffect(() => () => {
        for (const timer of toastTimers.current) clearTimeout(timer)
        toastTimers.current = []
      }, [])

      const dropToast = useCallback((id) => {
        setToasts((list) => list.filter((item) => item.id !== id))
      }, [])

      const pushToast = useCallback((toast) => {
        toastSeq.current += 1
        const id = 'toast-' + String(toastSeq.current)
        setToasts((list) => list.concat([Object.assign({ id: id, onClose: () => dropToast(id) }, toast)]))
        const ttl = toast.ttl === undefined ? (toast.actionLabel === undefined ? 9000 : 30000) : toast.ttl
        if (ttl > 0) toastTimers.current.push(setTimeout(() => dropToast(id), ttl))
        return id
      }, [dropToast])

      /* Send-to-chat (v0.14): one funnel for the three context menus. The
         insertion target is the CURRENT session's composer (scope.sessionId);
         a miss — service absent, no retained session, phase busy, CAS raced
         twice — still gives feedback: the payload is copied to the clipboard
         and a toast says so. */
      const sendToComposer = useCallback((payload) => {
        const applied = insertIntoComposer(props.ctx, sessionId, (actx, input, span) => {
          if (payload.mention !== undefined && payload.text !== undefined) {
            // Chip + trailing sentence (v0.13.5 diff line refs): the @file chip
            // first, then the line-range text at the NEW draft tail (the chip
            // changed both the draft and its rev). The facade appends a
            // separating space after a chip when none follows, so the text leg
            // goes in verbatim. If the text leg loses its CAS race twice the
            // chip still stands — the reference made it, that reads as sent.
            let chipApplied = false
            try {
              chipApplied = input.insertReference({
                source: 'reference',
                ref: payload.mention,
                label: payload.label,
                appearance: payload.appearance,
                clipboardText: payload.mention,
              }, span) === true
            } catch (error) { void error; chipApplied = false }
            if (chipApplied === false) return false
            try {
              let state = input.state.getSnapshot()
              for (let attempt = 0; attempt < 2; attempt += 1) {
                // The chip changed BOTH projections; the tail must be rebuilt
                // in detect coordinates (see detectTailSpanOf), or selectSpan
                // rejects it and the sentence silently vanishes.
                const tail = detectTailSpanOf(state)
                if (tail !== null) {
                  let textApplied = false
                  try { textApplied = actx.bail(actx, 'slash/input-insert-text', { text: payload.text, span: tail }) === true } catch (error) { void error; textApplied = false }
                  if (textApplied === true) return true
                }
                try { state = input.state.getSnapshot() } catch (error) { void error; return true }
              }
            } catch (error) { void error }
            return true
          }
          if (payload.appearance !== undefined) {
            return input.insertReference({
              source: 'reference',
              ref: payload.mention,
              label: payload.label,
              appearance: payload.appearance,
              clipboardText: payload.mention,
            }, span)
          }
          // Plain text rides the scoped insert-text event (bail value IS the
          // answer); a trailing space keeps the next keystroke off the token.
          return actx.bail(actx, 'slash/input-insert-text', { text: payload.text + ' ', span: span }) === true
        })
        if (applied === true) {
          pushToast({ text: t('toast.sentToChat'), icon: 'send', tone: 'ok', ttl: 6000 })
          return
        }
        copyText(payload.fallback)
        pushToast({ text: t('toast.sendCopied'), icon: 'tag', tone: 'warn', ttl: 6000 })
      }, [props.ctx, sessionId, pushToast, t])

      const sendFileReferenceToChat = useCallback((path) => {
        const mention = fileMentionOf(path)
        if (mention === null) { sendToComposer({ text: path, fallback: path }); return }
        sendToComposer({
          mention: mention,
          label: path.slice(-1) === '/' ? path.slice(0, -1) : baseName(path),
          appearance: path.slice(-1) === '/' ? 'folder' : 'file',
          fallback: path,
        })
      }, [sendToComposer])

      /* Self-describing text payloads for the commit/branch sends (v0.13.3 user
         feedback): a bare short hash or branch name is noise out of context —
         the text must say WHAT it is and WHERE from. The wording rides the
         fill() templates send.commitText / send.branchText; `repo` is the repo
         root's basename. An unknown root degrades to a neutral dash — fill()
         leaves unknown keys verbatim, so the callers must never let an
         undefined repo reach the template. The file @-chip is already
         self-describing and stays untouched. */
      const repoLabel = repoRoot === null ? '' : baseName(repoRoot)
      const sendGitSummaryToChat = useCallback((key, values) => {
        const repo = values.repo === undefined || values.repo === '' ? '—' : values.repo
        const text = fill(t(key), Object.assign({}, values, { repo: repo }))
        sendToComposer({ text: text, fallback: text })
      }, [t, sendToComposer])

      /* ---------- multi-select actions (issue #13) ---------- */

      /* Copy with feedback: plain copyText stays silent, which reads as "did
         nothing" the moment the paste target is in another app. */
      const copyValues = useCallback((values) => {
        if (values === null || values === undefined || values.length === 0) return
        copyText(clipboardLines(values))
        pushToast({ text: fill(t('selection.copied'), { n: values.length }), icon: 'tag', tone: 'ok', ttl: 2500 })
      }, [pushToast, t])

      /* ---------- worktrees (v0.22.0) ---------- */
      /* These bypass run(): worktreeAdd/Remove/Prune have their own payload
         shapes and refresh only the repository's worktree list, and a dirty
         removal is a two-step confirm (the first attempt returns
         worktree-dirty, which reopens the confirm with the destructive force
         wording). Busy is held by hand because refresh() has its own guard. */
      const createWorktree = async (draft) => {
        setBusy(true)
        setError(null)
        setErrorCode(null)
        try {
          await request('worktreeAdd', Object.assign({}, base, draft))
          setDialog(null)
          pushToast({ text: fill(t('toast.worktreeAdded'), { path: draft.path }), icon: 'check', tone: 'ok' })
          await refresh()
          return null
        } catch (caught) {
          return caught instanceof Error ? caught.message : String(caught)
        } finally {
          setBusy(false)
        }
      }
      const removeWorktree = async (tree, force) => {
        setBusy(true)
        setError(null)
        setErrorCode(null)
        try {
          await request('worktreeRemove', Object.assign({}, base, { path: tree.path, confirm: true, force: force === true }))
          setDialog(null)
          pushToast({ text: fill(t('toast.worktreeRemoved'), { path: tree.path }), icon: 'check', tone: 'ok' })
          await refresh()
          return null
        } catch (caught) {
          const message = caught instanceof Error ? caught.message : String(caught)
          if (caught instanceof Error && caught.code === 'worktree-dirty' && force !== true) {
            setDialog({ kind: 'worktreeRemove', tree: tree, force: true })
            return message
          }
          setDialog(null)
          setErrorCode(null)
          setError(message)
          return message
        } finally {
          setBusy(false)
        }
      }
      const pruneWorktrees = async () => {
        setBusy(true)
        setError(null)
        setErrorCode(null)
        try {
          const data = await request('worktreePrune', Object.assign({}, base, { confirm: true }))
          setDialog(null)
          pushToast({ text: t('toast.worktreePruned'), icon: 'check', tone: 'ok' })
          await refresh()
          return data
        } catch (caught) {
          setDialog(null)
          setErrorCode(null)
          setError(caught instanceof Error ? caught.message : String(caught))
          return null
        } finally {
          setBusy(false)
        }
      }

      /* Resolve the change selection against the CURRENT summary: paths move
         between groups on every stage/unstage, so the key ('group:path') is
         the only stable handle and the entry lookup must be fresh. */
      const changeSelectionGroups = () => {
        const changes = summary === null ? null : summary.changes
        const groups = { staged: [], other: [], tracked: [], untracked: [] }
        if (changes === null) return groups
        const byKey = new Map()
        for (const entry of changes.staged) byKey.set('staged:' + entry.path, entry)
        for (const entry of changes.unstaged) byKey.set('unstaged:' + entry.path, entry)
        for (const entry of changes.untracked) byKey.set('untracked:' + entry.path, entry)
        for (const entry of changes.conflicted) byKey.set('conflicted:' + entry.path, entry)
        for (const key of changeSelection) {
          const entry = byKey.get(key)
          if (entry === undefined) continue
          if (key.indexOf('staged:') === 0) groups.staged.push(entry.path)
          else groups.other.push(entry.path)
          // Conflicted rides the tracked lane, like the single-file discard does.
          if (key.indexOf('untracked:') === 0) groups.untracked.push(entry.path)
          else groups.tracked.push(entry.path)
        }
        return groups
      }
      const bulkStageChanges = () => {
        const groups = changeSelectionGroups()
        if (groups.other.length === 0) return
        void run('stage', { paths: groups.other })
      }
      const bulkUnstageChanges = () => {
        const groups = changeSelectionGroups()
        if (groups.staged.length === 0) return
        void run('unstage', { paths: groups.staged })
      }
      const openDiscardManyDialog = (scope) => {
        const groups = scope === undefined ? changeSelectionGroups() : scope
        if (groups.tracked.length === 0 && groups.untracked.length === 0) return
        setDialog({ kind: 'discardMany', tracked: groups.tracked, untracked: groups.untracked })
      }
      const copyChangeSelection = () => {
        const groups = changeSelectionGroups()
        copyValues(groups.staged.concat(groups.other))
      }
      /* Everything the folder-level verbs need, resolved from the CURRENT
         summary: a folder head only knows its own group, while "discard this
         folder" must cover every group below that path. Conflicted entries stay
         stageable but are left out of the bulk-discard set — the same rule as
         Discard All Changes. */
      const changeGroupsUnder = useCallback((folder) => {
        const groups = { staged: [], other: [], tracked: [], untracked: [] }
        if (summary === null) return groups
        const matches = folder === '' || folder === undefined
          ? () => true
          : (entry) => entry.path === folder || entry.path.startsWith(folder + '/')
        const add = (list, entryPath) => { if (list.indexOf(entryPath) < 0) list.push(entryPath) }
        for (const entry of summary.changes.conflicted) {
          if (matches(entry) === false) continue
          /* A conflict needs an explicit resolution; "discard this folder" must
             not resolve it silently, matching Discard All Changes. It stays
             stageable because staging is how a conflict is marked resolved. */
          add(groups.other, entry.path)
        }
        for (const entry of summary.changes.staged) {
          if (matches(entry) === false) continue
          add(groups.staged, entry.path)
          add(groups.tracked, entry.path)
        }
        for (const entry of summary.changes.unstaged) {
          if (matches(entry) === false) continue
          add(groups.other, entry.path)
          add(groups.tracked, entry.path)
        }
        for (const entry of summary.changes.untracked) {
          if (matches(entry) === false) continue
          add(groups.other, entry.path)
          add(groups.untracked, entry.path)
        }
        return groups
      }, [summary])
      const groupOfPath = useCallback((target) => {
        if (summary === null) return null
        for (const group of ['untracked', 'staged', 'unstaged', 'conflicted']) {
          if (summary.changes[group].some((entry) => entry.path === target) === true) return group
        }
        return null
      }, [summary])
      const addToGitignore = useCallback((target, directory) => {
        if (target === '') return
        void run('gitignoreAdd', { path: target, directory: directory === true }).then((data) => {
          if (data === undefined || data === null) return
          const key = data.added === true ? 'toast.gitignoreAdded' : 'toast.gitignoreExists'
          pushToast({ text: fill(t(key), { path: data.path }), icon: 'eyeOff', tone: 'ok' })
        })
      }, [run, pushToast, t])
      const folderMenu = useCallback((event, folder, group) => {
        if (group === 'ignored') {
          openMenuAt(event, [{ id: 'copy', icon: 'copy', tone: 'secondary', label: t('menu.copyFolder'), run: () => copyText(folder === '' ? '.' : folder) }])
          return
        }
        const groups = changeGroupsUnder(folder)
        const items = []
        if (groups.other.length > 0) {
          items.push({ id: 'stage', icon: 'plus', tone: 'success', label: fill(t('menu.stageFolderN'), { n: groups.other.length }), run: () => { void run('stage', { paths: groups.other }) } })
        }
        if (groups.staged.length > 0) {
          items.push({ id: 'unstage', icon: 'minus', tone: 'warn', label: fill(t('menu.unstageFolderN'), { n: groups.staged.length }), run: () => { void run('unstage', { paths: groups.staged }) } })
        }
        const total = groups.tracked.length + groups.untracked.length
        if (total > 0) {
          items.push({ id: 'discard', icon: 'undo', tone: 'danger', danger: true, label: fill(t('menu.discardFolderN'), { n: total }), run: () => openDiscardManyDialog(groups) })
        }
        /* .gitignore only governs UNTRACKED paths: a folder whose changes are
           all tracked would keep every row after the append. Offer the verb
           only when it can actually change what the list shows. */
        if (folder !== '' && groups.untracked.length > 0) {
          if (items.length > 0) items.push(null)
          items.push({ id: 'gitignore', icon: 'eyeOff', tone: 'warn', label: t('menu.addGitignore'), run: () => addToGitignore(folder, true) })
        }
        if (items.length > 0) items.push(null)
        items.push({ id: 'copy', icon: 'copy', tone: 'secondary', label: t('menu.copyFolder'), run: () => copyText(folder === '' ? '.' : folder) })
        openMenuAt(event, items)
      }, [changeGroupsUnder, run, t, openDiscardManyDialog, addToGitignore, openMenuAt, copyText])
      const diffPathMenu = useCallback((event, target, directory) => {
        /* A commit diff names a path that is not in the working tree: discard
           and gitignore would have nothing to act on (and the latter could
           hide a same-named working file), so that view only copies. */
        if (diffContext === null || diffContext.kind !== 'worktree') {
          openMenuAt(event, [{ id: 'copy', icon: 'copy', tone: 'secondary', label: t(directory === true ? 'menu.copyFolder' : 'action.copyPath'), run: () => copyText(target) }])
          return
        }
        if (directory === true) {
          const groups = changeGroupsUnder(target)
          const total = groups.tracked.length + groups.untracked.length
          const items = []
          if (total > 0) {
            items.push({ id: 'discard', icon: 'undo', tone: 'danger', danger: true, label: fill(t('menu.discardFolderN'), { n: total }), run: () => openDiscardManyDialog(groups) })
          }
          if (groups.untracked.length > 0) {
            items.push({ id: 'gitignore', icon: 'eyeOff', tone: 'warn', label: t('menu.addGitignore'), run: () => addToGitignore(target, true) })
          }
          if (items.length > 0) items.push(null)
          items.push({ id: 'copy', icon: 'copy', tone: 'secondary', label: t('menu.copyFolder'), run: () => copyText(target) })
          openMenuAt(event, items)
          return
        }
        const group = groupOfPath(target)
        const items = []
        if (group !== null) {
          items.push({ id: 'discard', icon: 'undo', tone: 'danger', danger: true, label: t('action.discard'), run: () => setDialog({ kind: 'discard', item: { path: target }, group: group }) })
          if (group === 'untracked') {
            items.push({ id: 'gitignore', icon: 'eyeOff', tone: 'warn', label: t('menu.addGitignore'), run: () => addToGitignore(target, false) })
          }
          items.push(null)
        }
        items.push({ id: 'copy', icon: 'copy', tone: 'secondary', label: t('action.copyPath'), run: () => copyText(target) })
        openMenuAt(event, items)
      }, [diffContext, changeGroupsUnder, groupOfPath, openDiscardManyDialog, addToGitignore, openMenuAt, t, copyText])
      /* A refresh that resolves a selected key away (file staged, discarded,
         renamed) must not keep it selected. */
      useEffect(() => {
        setChangeSelection((previous) => {
          if (previous.size === 0) return previous
          const changes = summary === null ? null : summary.changes
          if (changes === null) return previous
          const alive = new Set()
          for (const entry of changes.conflicted) alive.add('conflicted:' + entry.path)
          for (const entry of changes.staged) alive.add('staged:' + entry.path)
          for (const entry of changes.unstaged) alive.add('unstaged:' + entry.path)
          for (const entry of changes.untracked) alive.add('untracked:' + entry.path)
          const next = new Set()
          for (const key of previous) {
            if (alive.has(key) === true) next.add(key)
          }
          return next.size === previous.size ? previous : next
        })
      }, [summary])
      /* Changes-list keyboard scope: Ctrl/Cmd+C copies paths, Delete opens the
         grouped discard confirm, Ctrl+A selects everything but ignored, Esc
         clears. Typing targets keep their native behaviour. */
      const onChangesKeyDown = (event) => {
        if (isTypingTarget(event.target) === true) return
        const mod = isToggleModifier(event)
        if (mod === true && (event.key === 'c' || event.key === 'C')) {
          const groups = changeSelectionGroups()
          const paths = groups.staged.concat(groups.other)
          if (paths.length === 0) return
          event.preventDefault()
          copyValues(paths)
          return
        }
        if (event.key === 'Delete' || event.key === 'Backspace') {
          if (changeSelection.size === 0) return
          event.preventDefault()
          openDiscardManyDialog()
          return
        }
        if (mod === true && (event.key === 'a' || event.key === 'A')) {
          const changes = summary === null ? null : summary.changes
          if (changes === null) return
          event.preventDefault()
          const next = new Set()
          for (const entry of changes.conflicted) next.add('conflicted:' + entry.path)
          for (const entry of changes.staged) next.add('staged:' + entry.path)
          for (const entry of changes.unstaged) next.add('unstaged:' + entry.path)
          for (const entry of changes.untracked) next.add('untracked:' + entry.path)
          onChangeSelection(next)
          return
        }
        if (event.key === 'Escape') onChangeSelection(new Set())
      }
      /* History keyboard scope: Ctrl/Cmd+C copies full hashes, Esc clears.
         Delete has no commit analogue — deliberately unmapped. */
      const onHistoryKeyDown = (event) => {
        if (isTypingTarget(event.target) === true) return
        if (isToggleModifier(event) === true && (event.key === 'c' || event.key === 'C')) {
          if (pickedCommits.size === 0) return
          event.preventDefault()
          copyValues(Array.from(pickedCommits))
          return
        }
        /* Enter = the keyboard twin of the double-click: open the picked
           commit's detail. Exactly one pick — with several, the intent is
           ambiguous, so Enter does nothing. */
        if (event.key === 'Enter' && pickedCommits.size === 1) {
          event.preventDefault()
          const hash = pickedCommits.values().next().value
          const commit = commits.find((entry) => entry.hash === hash)
          if (commit !== undefined) { void selectCommit(commit); return }
        }
        if (event.key === 'Escape') onCommitPicks(new Set())
      }
      /* Branch-tree Delete: group the picked refs by kind and hand them to ONE
         confirm dialog (head branches never get here — BranchTree filters). */
      const deleteBranchEntries = (entries) => {
        const locals = []
        const remotes = []
        const tags = []
        for (const item of entries) {
          if (item.kind === 'local') locals.push(item.name)
          else if (item.kind === 'tag') tags.push(item.name)
          else {
            const slash = item.name.indexOf('/')
            remotes.push({
              remote: slash >= 0 ? item.name.slice(0, slash) : item.name,
              branch: slash >= 0 ? item.name.slice(slash + 1) : item.name,
            })
          }
        }
        if (locals.length === 0 && remotes.length === 0 && tags.length === 0) return
        setDialog({ kind: 'deleteRefs', locals: locals, remotes: remotes, tags: tags })
      }
      /* Batch local delete lives beside the single delete below so both take
         the same branch-unmerged second confirmation path. */

      const branchMenu = useCallback((event, entry, picked) => {
        const current = branches === null ? '' : branches.branch
        const isLocal = entry.remote !== true && entry.tag !== true
        const reason = t('action.unavailable')
        /* Multi-select menu: the verbs that only make sense for one ref
           (checkout, merge, rebase, rename…) are dropped, not greyed — the
           selection itself already says what the user is going for. */
        if (picked !== null && picked !== undefined && picked.length > 1) {
          const locals = picked.filter((item) => item.kind === 'local' && item.entry.head !== true)
          const remotes = picked.filter((item) => item.kind === 'remote')
          const tags = picked.filter((item) => item.kind === 'tag')
          openMenuAt(event, [
            { id: 'copyNames', icon: 'tag', tone: 'secondary', label: fill(t('menu.copyNamesN'), { n: picked.length }), run: () => copyValues(picked.map((item) => item.name)) },
            null,
            locals.length > 0 ? { id: 'deleteLocal', icon: 'trash', tone: 'danger', danger: true, label: fill(t('menu.deleteLocalN'), { n: locals.length }), run: () => setDialog({ kind: 'deleteRefs', locals: locals.map((item) => item.name), remotes: [], tags: [] }) } : null,
            remotes.length > 0 ? { id: 'deleteRemote', icon: 'trash', tone: 'danger', danger: true, label: fill(t('menu.deleteRemoteN'), { n: remotes.length }), run: () => setDialog({ kind: 'deleteRefs', locals: [], remotes: remotes.map((item) => { const slash = item.name.indexOf('/'); return { remote: slash >= 0 ? item.name.slice(0, slash) : item.name, branch: slash >= 0 ? item.name.slice(slash + 1) : item.name } }), tags: [] }) } : null,
            tags.length > 0 ? { id: 'deleteTags', icon: 'trash', tone: 'danger', danger: true, label: fill(t('menu.deleteTagsN'), { n: tags.length }), run: () => setDialog({ kind: 'deleteRefs', locals: [], remotes: [], tags: tags.map((item) => item.name) }) } : null,
          ].filter((item) => item !== null))
          return
        }
        /* v0.24.0: the label was always 拉取, but this only ran git fetch.
           The checked-out branch now takes a real pull (merge, the new
           default); a non-HEAD branch keeps the safe refspec update, because
           git pull would merge into HEAD instead of into that branch. */
        const updateItem = {
          id: 'update', icon: 'fetch', tone: 'cyan', label: t('action.update'),
          run: () => {
            if (entry.head === true) {
              const upstream = entry.upstream
              if (upstream === null || upstream === undefined || upstream === '') { void run('fetch', { prune: true }); return }
              void run('pull', { mode: 'merge' })
              return
            }
            const upstream = entry.upstream
            if (upstream === null || upstream === undefined || upstream === '') { void run('fetch', { prune: true }); return }
            const slash = upstream.indexOf('/')
            const remote = slash >= 0 ? upstream.slice(0, slash) : upstream
            void run('fetch', { remote: remote, branch: entry.name + ':' + entry.name })
          },
        }
        const pushItem = { id: 'push', icon: 'push', tone: 'success', label: t('action.push'), disabled: blocked, reason: t('operation.hint'), run: () => setDialog({ kind: 'push' }) }
        const items = [
          { id: 'checkout', icon: 'checkout', tone: 'accent', label: t('action.checkout'), disabled: entry.head === true || entry.tag === true || blocked, reason: blocked ? t('operation.hint') : reason, run: () => { void checkout(entry) } },
          // v0.21.2: on a LOCAL row the two high-frequency verbs sit right under
          // 签出 (2nd/3rd) instead of past 删除; remote/tag rows keep the old
          // tail placement (their menu is about the ref, not the working tree).
          isLocal ? updateItem : null,
          isLocal ? pushItem : null,
          isLocal ? { id: 'rebase', icon: 'compare', tone: 'violet', label: current === '' ? t('action.rebaseCurrentOnto') : fill(t('action.rebaseBranchOnto'), { current: current, branch: entry.name }), disabled: entry.head === true || blocked, reason: blocked ? t('operation.hint') : reason, run: () => { void run('rebase', { onto: entry.name }); if (current !== '') pushToast({ text: fill(t('toast.rebaseStarted'), { current: current, branch: entry.name }), icon: 'compare', tone: 'warn' }) } } : null,
          isLocal ? { id: 'merge', icon: 'compare', tone: 'accent', label: current === '' ? t('action.mergeIntoCurrent') : fill(t('action.mergeBranchInto'), { current: current, branch: entry.name }), disabled: entry.head === true || blocked, reason: blocked ? t('operation.hint') : reason, run: () => setDialog({ kind: 'merge', branch: entry.name }) } : null,
          { id: 'compare', icon: 'filter', tone: 'violet', label: t('action.compare'), disabled: entry.head === true || current === '', reason: reason, run: () => { void compareWith(current, entry.name) } },
          { id: 'send', icon: 'send', tone: 'accent', label: t('menu.sendToChat'), run: () => sendGitSummaryToChat('send.branchText', { name: entry.name, repo: repoLabel }) },
          { id: 'copy', icon: 'tag', tone: 'secondary', label: t('action.copyName'), run: () => copyValues([entry.name]) },
          null,
          { id: 'favorite', icon: 'star', tone: 'warn', label: t('action.favorite'), active: favorites.indexOf(entry.name) >= 0, run: () => toggleFavoriteBranch(entry.name) },
          /* Upstream management (issue #18). The remote-picker submenu is
             built INSIDE run() — branches.remote is read at click time, not
             render time, so branchMenu's useCallback deps stay untouched
             (remoteBranches is defined AFTER this callback; a render-time
             reference would be the classic hooks TDZ trap). */
          isLocal ? { id: 'setUpstream', icon: 'fetch', tone: 'cyan', label: t('action.setUpstream'), disabled: branches === null || branches.remote.length === 0, reason: reason, run: (event) => openMenuAt(event, branches.remote.map((remoteEntry) => ({
            id: 'upstream:' + remoteEntry.name,
            icon: 'fetch', tone: 'cyan',
            label: remoteEntry.name,
            active: entry.upstream === remoteEntry.name,
            run: () => { void run('branch-upstream', { branch: entry.name, upstream: remoteEntry.name }) },
          }))) } : null,
          isLocal && entry.upstream !== null && entry.upstream !== undefined ? { id: 'unsetUpstream', icon: 'undo', tone: 'secondary', label: t('action.unsetUpstream'), run: () => { void run('branch-upstream', { branch: entry.name, unset: true }) } } : null,
          /* Remote rows get the tracking form: the local branch is created
             FROM the remote ref with --track in one step (issue #18 item 5),
             replacing the plain "new branch from" which could not bind. */
          entry.remote === true
            ? { id: 'createTracking', icon: 'branchCreate', tone: 'success', label: t('action.createLocalBranch'), run: () => setDialog({ kind: 'createTracking', from: entry.name, name: entry.name.slice(entry.name.indexOf('/') + 1) }) }
            : { id: 'newBranch', icon: 'plus', tone: 'success', label: t('action.newBranchFrom'), run: () => setDialog({ kind: 'newBranch', from: entry.name }) },
          isLocal ? { id: 'rename', icon: 'file', tone: 'primary', label: t('action.rename'), run: () => setDialog({ kind: 'renameBranch', from: entry.name }) } : null,
          isLocal ? { id: 'delete', icon: 'trash', tone: 'danger', label: t('action.delete'), danger: true, disabled: entry.head === true, reason: reason, run: () => setDialog({ kind: 'deleteBranch', name: entry.name }) } : null,
          entry.tag === true
            ? { id: 'delete', icon: 'trash', tone: 'danger', label: t('action.delete'), danger: true, run: () => setDialog({ kind: 'deleteRefs', locals: [], remotes: [], tags: [entry.name] }) }
            : (isLocal ? null : {
                id: 'delete', icon: 'trash', tone: 'danger', label: t('action.delete'), danger: true,
                run: () => {
                  const slash = entry.name.indexOf('/')
                  setDialog({
                    kind: 'deleteRefs', locals: [], tags: [],
                    remotes: [{ remote: slash >= 0 ? entry.name.slice(0, slash) : entry.name, branch: entry.name.slice(slash + 1) }],
                  })
                },
              }),
          entry.tag === true && branches !== null && Array.isArray(branches.remotes) && branches.remotes.length > 0
            ? { id: 'deleteRemoteTag', icon: 'trash', tone: 'danger', label: t('more.tagDeleteRemote'), danger: true, disabled: blocked, reason: blocked ? t('operation.hint') : reason, run: () => setDialog({ kind: 'deleteRemoteTag', initialValue: entry.name }) }
            : null,
          null,
          isLocal ? null : updateItem,
          isLocal ? null : pushItem,
        ].filter((item) => item !== null)
        openMenuAt(event, items)
      }, [branches, checkout, run, mergeWithMode, t, compareWith, toggleFavoriteBranch, openMenuAt, favorites, blocked, sendGitSummaryToChat, repoLabel, copyValues, pushToast])

      const commitMenu = useCallback((event, commit) => {
        const shortHash = commit.hash.slice(0, 7)
        /* Multi-select: copy every picked hash and cherry-pick them as ONE
           sequence, oldest first (the graph lists newest first, so the walk
           order reverses). Verbs that only make sense against one commit
           (checkout, branch, tag, reset, revert) drop out entirely. */
        if (pickedCommits.has(commit.hash) === true && pickedCommits.size > 1) {
          const ordered = []
          for (const entry of commits) {
            if (pickedCommits.has(entry.hash) === true) ordered.push(entry.hash)
          }
          const oldestFirst = ordered.slice().reverse()
          openMenuAt(event, [
            { id: 'copyHashes', icon: 'tag', tone: 'secondary', label: fill(t('menu.copyHashesN'), { n: pickedCommits.size }), run: () => copyValues(Array.from(pickedCommits)) },
            null,
            { id: 'cherry', icon: 'commit', tone: 'accent', label: fill(t('menu.cherryN'), { n: pickedCommits.size }), disabled: blocked, reason: t('operation.hint'), run: () => { void run('cherryPick', { hashes: oldestFirst }) } },
          ])
          return
        }
        const items = [
          { id: 'details', icon: 'file', tone: 'primary', label: t('action.viewFiles'), run: () => { void selectCommit(commit) } },
          { id: 'copy', icon: 'tag', tone: 'secondary', label: t('action.copyHash'), run: () => { copyText(commit.hash) } },
          { id: 'send', icon: 'send', tone: 'accent', label: t('menu.sendToChat'), run: () => {
            // A commit whose subject is empty (git tolerates empty messages)
            // degrades to the old bare-hash payload instead of faking one.
            const subject = typeof commit.subject === 'string' ? commit.subject.trim() : ''
            if (subject === '') { sendToComposer({ text: shortHash, fallback: shortHash }); return }
            sendGitSummaryToChat('send.commitText', { hash: shortHash, subject: subject, repo: repoLabel })
          } },
          null,
          { id: 'checkout', icon: 'checkout', tone: 'accent', label: t('action.checkout'), run: () => setDialog({ kind: 'checkoutCommit', hash: commit.hash }) },
          { id: 'branch', icon: 'plus', tone: 'success', label: t('action.newBranchHere'), run: () => setDialog({ kind: 'newBranch', from: commit.hash }) },
          { id: 'tag', icon: 'tag', tone: 'warn', label: t('action.newTag'), run: () => setDialog({ kind: 'newTag', hash: commit.hash }) },
          null,
          { id: 'cherry', icon: 'commit', tone: 'accent', label: t('action.cherryPick'), disabled: blocked, reason: t('operation.hint'), run: () => { void run('cherryPick', { hash: commit.hash }) } },
          { id: 'revert', icon: 'undo', tone: 'danger', label: t('action.revert'), disabled: blocked, reason: t('operation.hint'), run: () => { void run('revert', { hash: commit.hash }) } },
          null,
          { id: 'resetSoft', icon: 'undo', tone: 'warn', label: t('action.resetSoft'), disabled: blocked, reason: t('operation.hint'), run: () => setDialog({ kind: 'reset', hash: commit.hash, mode: 'mixed' }) },
          { id: 'resetHard', icon: 'trash', tone: 'danger', label: t('action.resetHard'), danger: true, disabled: blocked, reason: t('operation.hint'), run: () => setDialog({ kind: 'reset', hash: commit.hash, mode: 'hard' }) },
        ]
        openMenuAt(event, items)
      }, [run, selectCommit, t, openMenuAt, blocked, sendToComposer, sendGitSummaryToChat, repoLabel, pickedCommits, commits, copyValues])

      /* The dock services are probed once per context, not per menu open: a
         right-click must not pay four ctx.get() round trips. */
      const sideDock = useMemo(() => ({
        openFile: (function () {
          const dock = fileDockOf(props.ctx)
          if (dock === null) return null
          return (absolute) => dock.openFile(scope, absolute)
        })(),
      }), [props.ctx, scope])

      /* "Open the file in the right sidebar" (issue #28). The dock is a FILE
         surface (better-sidebar's editor tab), which is the verb the request
         asked for — reading the change is what the diff entry above already
         does. Without that capability the row stays visible but disabled with
         the reason attached, so a user on the native seat learns why. */
      const openFileDock = sideDock.openFile
      const openFileItem = useCallback((path) => {
        if (openFileDock === null) {
          return { id: 'openFile', icon: 'file', tone: 'secondary', label: t('action.openInSidebar'), disabled: true, reason: t('diff.openFile.unavailable') }
        }
        return {
          id: 'openFile',
          icon: 'file',
          tone: 'primary',
          label: t('action.openInSidebar'),
          run: () => {
            try {
              openFileDock(absolutePathOf(repoRoot, path))
            } catch (error) { setNote(t('diff.openFile.failed')) }
          },
        }
      }, [openFileDock, repoRoot, t, setNote])

      const changeMenu = useCallback((event, item, group) => {
        /* Multi-select: right-clicking a row that belongs to the selection
           acts on the WHOLE selection (stage N / unstage N / discard N). */
        if (changeSelection.has(group + ':' + item.path) === true && changeSelection.size > 1) {
          const groups = changeSelectionGroups()
          const allPaths = groups.staged.concat(groups.other)
          openMenuAt(event, [
            groups.other.length > 0 ? { id: 'stage', icon: 'plus', tone: 'success', label: fill(t('menu.stageN'), { n: groups.other.length }), run: () => { void run('stage', { paths: groups.other }) } } : null,
            groups.staged.length > 0 ? { id: 'unstage', icon: 'minus', tone: 'warn', label: fill(t('menu.unstageN'), { n: groups.staged.length }), run: () => { void run('unstage', { paths: groups.staged }) } } : null,
            { id: 'discard', icon: 'undo', tone: 'danger', danger: true, label: fill(t('menu.discardN'), { n: groups.tracked.length + groups.untracked.length }), run: () => openDiscardManyDialog() },
            null,
            { id: 'copy', icon: 'tag', tone: 'secondary', label: fill(t('menu.copyPathsN'), { n: allPaths.length }), run: () => copyValues(allPaths) },
          ].filter((entry) => entry !== null))
          return
        }
        const items = [
          { id: 'diff', icon: 'file', tone: 'primary', label: t('action.showDiff'), run: () => { showDiff({ path: item.path, staged: group === 'staged', untracked: group === 'untracked' }) } },
          openFileItem(item.path),
          { id: 'sendRef', icon: 'send', tone: 'accent', label: t('menu.sendToChat'), run: () => sendFileReferenceToChat(item.path) },
          null,
          group === 'staged'
            ? { id: 'unstage', icon: 'minus', tone: 'warn', label: t('action.unstage'), run: () => { void run('unstage', { paths: [item.path] }) } }
            : { id: 'stage', icon: 'plus', tone: 'success', label: t('action.stage'), run: () => { void run('stage', { paths: [item.path] }) } },
          { id: 'discard', icon: 'undo', tone: 'danger', label: t('action.discard'), danger: true, run: () => setDialog({ kind: 'discard', item: item, group: group }) },
          ...(group === 'untracked' ? [{ id: 'gitignore', icon: 'eyeOff', tone: 'warn', label: t('menu.addGitignore'), run: () => addToGitignore(item.path, false) }] : []),
          null,
          { id: 'copy', icon: 'tag', tone: 'secondary', label: t('action.copyPath'), run: () => { copyText(item.path) } },
        ]
        openMenuAt(event, items)
      }, [showDiff, run, t, openMenuAt, sendFileReferenceToChat, sendToComposer, changeSelection, changeSelectionGroups, openDiscardManyDialog, addToGitignore, copyValues, openFileItem])

      /* The commit-detail file list shares the working-tree row menu, minus the
         staging verbs: a committed file's diff replays against its commit. */
      const detailFileMenu = useCallback((event, file) => {
        openMenuAt(event, [
          { id: 'diff', icon: 'file', tone: 'primary', label: t('action.showDiff'), run: () => {
            setSelectedPath(file.path)
            showDiff({
              hash: detail === null || detail === undefined ? undefined : detail.hash,
              subject: detail === null || detail === undefined ? '' : detail.subject,
              path: file.path,
            })
          } },
          openFileItem(file.path),
          { id: 'sendRef', icon: 'send', tone: 'accent', label: t('menu.sendToChat'), run: () => sendFileReferenceToChat(file.path) },
          null,
          { id: 'copy', icon: 'tag', tone: 'secondary', label: t('action.copyPath'), run: () => { copyText(file.path) } },
        ])
      }, [detail, showDiff, openMenuAt, sendFileReferenceToChat, sendToComposer, t, openFileItem])

      /* The diff pane's own context menu (v0.13.5): select text in the diff,
         right-click, send a self-describing line reference to the composer.
         The window selection is read BEFORE the menu opens — some platforms
         clear it the moment a context menu shows — and the whole payload is
         computed right here, so the menu items run from captured values and
         never depend on a selection that may no longer exist. A selection
         outside the diff rows keeps the browser's own menu: preventDefault is
         skipped and no item appears (the old behaviour).

         LAST-RESORT SEMANTICS (v0.13.5 forward compat): the rows under this
         pane may be HOST-rendered (ui-primitives DiffBlock), and a future DSH
         is free to add its own context-menu surface to that component. React
         dispatches synthetic contextmenu handlers in bubble order — innermost
         first — so an inner handler that claimed the event (opened its menu
         or called preventDefault) has already set defaultPrevented by the
         time this container handler runs. That check is the FIRST statement:
         if the host handled it we return and the host menu stands alone —
         never two menus at once, never an override. An unusable selection
         also returns without preventDefault (browser menu preserved). Only a
         valid diff selection that NOTHING else handled reaches our menu.
         UPGRADE MEMO (diff-右键向前兼容): DiffBlock today exposes NO menu
         surface and NO extension prop — DiffBlockProps is exactly
         { diffs, labels, maxLines, className } (ui-primitives DiffBlock.tsx);
         its only stable hook is the `data-diff` marker on the root div, which
         this pane already keys on. When upstream ships a menu surface (most
         likely an onRowContextMenu / items prop mounted on the row div or the
         body container), MIGRATE to that prop — feed it our line-reference
         items and RETIRE this container-level handler — the absorption
         pattern dsh-better-workspace uses (host menu surface + host
         dictionary, own entries appended last), not an event race. Until
         then this handler stays deliberately last-resort. */
      const onDiffPaneContextMenu = useCallback((event) => {
        if (event.defaultPrevented === true) return // an inner (host DiffBlock) handler already owns this event
        const saved = savedSelectionOf()
        const resolved = saved === null ? null : resolveDiffSelection(patch, saved)
        if (saved === null || resolved === null) return
        event.preventDefault()
        const path = selectedPath
        const hasFile = typeof path === 'string' && path !== ''
        const branchName = branches === null ? '' : branches.branch
        const mention = hasFile === true ? fileMentionOf(path) : null
        const snippet = resolved.text.length > DIFF_SNIPPET_MAX ? resolved.text.slice(0, DIFF_SNIPPET_MAX) : resolved.text
        const text = resolved.kind === 'lines' && hasFile === true
          ? diffSpanTextOf(t, diffContext, resolved.span, branchName)
          : snippet
        const plain = (mention === null ? (hasFile === true ? path : '') : mention) + ' ' + text
        const sendChip = () => {
          if (mention === null || hasFile === false) { sendToComposer({ text: text, fallback: text }); return }
          sendToComposer({ mention: mention, label: baseName(path), appearance: 'file', text: text, fallback: plain })
        }
        const items = [
          hasFile === true && resolved.kind === 'lines'
            ? { id: 'sendDiffLines', icon: 'send', tone: 'accent', label: t('menu.sendDiffLinesToChat'), run: sendChip }
            : { id: 'sendDiffSnippet', icon: 'send', tone: 'accent', label: t(resolved.kind === 'lines' ? 'menu.sendDiffLinesToChat' : 'menu.sendDiffSnippetToChat'), run: sendChip },
          null,
          { id: 'copyDiffRef', icon: 'tag', tone: 'secondary', label: t('menu.copyDiffRef'), run: () => { copyText(plain) } },
        ]
        openMenuAt(event, items)
      }, [patch, selectedPath, diffContext, branches, openMenuAt, sendToComposer, t])

      const submitDialog = useCallback(async (state, value) => {
        setDialog(null)
        if (state.kind === 'newBranch') { await run('checkout', { branch: value, create: true, startPoint: state.from }); return }
        /* From a remote ref (issue #18): --track binds the upstream in the
           same checkout -b, so "create" and "set upstream" are one motion. */
        if (state.kind === 'createTracking') { await run('checkout', { branch: value, create: true, startPoint: state.from, track: true }); return }
        if (state.kind === 'renameBranch') { await run('branchRename', { from: state.from, to: value }); return }
        if (state.kind === 'newTag') { await run('tagCreate', { name: value, hash: state.hash }); return }
        if (state.kind === 'deleteTag') { await run('tagDelete', { name: value }); return }
        /* SCM ▸ Commit ▸ variants: one dialog, four (all/staged × amend/sign)
           shapes. `all` stages every visible change first — the paths go in
           explicitly, never '.', so the host's root guard stays shut. */
        if (state.kind === 'commitMsg') {
          const paths = state.all === true
            ? summary === null ? [] : summary.changes.staged.concat(summary.changes.unstaged, summary.changes.untracked).map((entry) => entry.path)
            : undefined
          await run('commit', { message: value, paths: paths, amend: state.amend === true, signoff: state.sign === true })
          return
        }
      }, [run])

      /* ---------- toasts + undo ---------- */

      /* A card's undo runs inside the card (its own repository base), so it asks
         the panel to retire the toast it handed out — the toast stack is one
         panel-level surface, not one per card. */
      const dropUndoToast = useCallback((undoId) => {
        setToasts((list) => list.filter((item) => item.undoId !== undoId))
      }, [])

      // The delete really happened; the host kept an object id for a while, and this
      // asks it to recreate the branch / stash entry from that id.
      const undoAction = useCallback(async (id) => {
        const data = await guard(() => request('undoApply', Object.assign({}, base, { id: id })))
        if (data === undefined) return
        dropUndoToast(id)
        await refresh()
        pushToast({ text: t('toast.restored') + ' · ' + data.label, icon: 'check', tone: 'ok', ttl: 6000 })
      }, [base, guard, refresh, pushToast, dropUndoToast, t])

      /* Deleting a local branch that is not fully merged is a two-step
         decision: the host answers the plain delete with branch-unmerged, and
         this opens a second confirmation that force-deletes on top of the undo
         toast. The quiet attempt deliberately bypasses guard(): the first
         refusal is a question, not an error banner. */
      const attemptBranchDelete = useCallback(async (payload) => {
        setBusy(true)
        setError(null)
        setErrorCode(null)
        try {
          return { data: await request('branchDelete', Object.assign({}, base, payload)) }
        } catch (caught) {
          const failure = caught instanceof Error ? caught : new Error(String(caught))
          return { error: failure }
        } finally {
          setBusy(false)
        }
      }, [base])

      const finishBranchDelete = useCallback(async (data, names) => {
        await refresh()
        if (repoRoot !== null) notifyBranchSwitched(sessionId, repoRoot, 'panel')
        if (data.undo === undefined) return
        const single = names.length === 1
        pushToast({
          text: single ? fill(t('toast.branchDeleted'), { name: names[0] }) : fill(t('toast.branchesDeleted'), { n: names.length }),
          icon: 'trash',
          tone: 'warn',
          undoId: data.undo.id,
          actionLabel: t('toast.undo'),
          onAction: () => { void undoAction(data.undo.id) },
        })
      }, [refresh, repoRoot, sessionId, pushToast, undoAction, t])

      const deleteBranchNames = useCallback(async (names, force) => {
        const payload = force === true
          ? { names: names, confirm: true, force: true }
          : { names: names, confirm: true }
        const result = await attemptBranchDelete(payload)
        if (result.error !== undefined) {
          if (force !== true && result.error.code === 'branch-unmerged') {
            setDialog({ kind: 'deleteBranchForce', names: names })
            return
          }
          setError(result.error.message)
          setErrorCode(typeof result.error.code === 'string' ? result.error.code : null)
          return
        }
        await finishBranchDelete(result.data, names)
      }, [attemptBranchDelete, finishBranchDelete])

      const deleteBranch = useCallback((name) => deleteBranchNames([name], false), [deleteBranchNames])

      /* Batch local delete keeps the same two-step path; the old plain-function
         shape stays (invariant 12) so the delete-refs dialog can call it. */
      const deleteBranches = async (names) => {
        await deleteBranchNames(names, false)
      }

      const dropStash = useCallback(async (ref) => {
        const data = await run('stashDrop', { ref: ref, confirm: true })
        if (data === undefined) return
        if (data.undo === undefined) return
        pushToast({
          text: fill(t('toast.stashDropped'), { ref: ref }),
          icon: 'trash',
          tone: 'warn',
          undoId: data.undo.id,
          actionLabel: t('toast.undo'),
          onAction: () => { void undoAction(data.undo.id) },
        })
      }, [run, pushToast, undoAction, t])

      /* SCM ▸ Changes ▸ Discard All Changes: every non-conflicted tracked path
         (staged AND unstaged) returns to HEAD, untracked goes through
         `clean -fd`. Dedupe matters: a path can appear in both groups. Conflicted
         entries stay untouched — a merge conflict needs a decision, not a silent
         side-taking; the dialog says so. */
      const discardAllChanges = useCallback(async () => {
        const changes = summary === null ? null : summary.changes
        if (changes === null) return
        const tracked = Array.from(new Set([
          ...changes.staged.map((entry) => entry.path),
          ...changes.unstaged.map((entry) => entry.path),
        ]))
        const untracked = changes.untracked.map((entry) => entry.path)
        if (tracked.length > 0) {
          const data = await run('discard', { paths: tracked, confirm: true })
          if (data === undefined) return
        }
        if (untracked.length > 0) await run('discard', { paths: untracked, untracked: true, confirm: true })
      }, [run, summary])

      /* SCM ▸ Commit ▸ Undo Last Commit: a soft reset to HEAD~1 keeps the
         commit's work staged, exactly like VS Code's undo. The commit leaves
         the branch but stays in the reflog — no undo handle needed. */
      const undoLastCommit = useCallback(async () => {
        await run('reset', { hash: 'HEAD~1', mode: 'soft', confirm: true })
      }, [run])

      // A discard really overwrote the working tree, so it hands back the same
      // kind of handle a delete does: the host snapshotted the bytes first.
      const discardChanges = useCallback(async (item, group) => {
        const data = await run('discard', { paths: [item.path], untracked: group === 'untracked', confirm: true })
        if (data === undefined) return
        if (data.undo === undefined) {
          // The host declined to snapshot (too big / not faithfully reproducible);
          // say so instead of letting the toast promise an undo that is not there.
          if (data.undoBlocked === true) {
            pushToast({ text: fill(t('toast.discardNoUndo'), { path: item.path }), icon: 'trash', tone: 'warn' })
          }
          return
        }
        pushToast({
          text: fill(t('toast.discarded'), { path: item.path }),
          icon: 'trash',
          tone: 'warn',
          undoId: data.undo.id,
          actionLabel: t('toast.undo'),
          onAction: () => { void undoAction(data.undo.id) },
        })
      }, [run, pushToast, undoAction, t])

      // A toast is transient; this keeps the same handles reachable afterwards, so
      // undoing a delete never depends on catching a floating chip in time.
      const openUndoMenu = useCallback(async (event) => {
        const data = await guard(() => request('undoList', base))
        if (data === undefined) return
        const entries = Array.isArray(data.items) ? data.items.slice().reverse() : []
        if (entries.length === 0) {
          pushToast({ text: t('undo.empty'), icon: 'undo', ttl: 6000 })
          return
        }
        openMenuAt(event, entries.map((entry) => ({
          id: 'undo:' + entry.id,
          icon: 'undo',
          tone: 'warn',
          label: (entry.kind === 'branch-delete' ? t('undo.branch') : entry.kind === 'stash-drop' ? t('undo.stash') : entry.kind === 'discard' ? t('undo.discard') : entry.kind) + ' · ' + entry.label,
          run: () => { void undoAction(entry.id) },
        })))
      }, [base, guard, openMenuAt, pushToast, t, undoAction])

      /* ---------- shared pieces ---------- */

      /* The scanned row keeps the branch it had when the workspace was
         listed; after a checkout the branch pill and the tree move on, so the
         repo label must follow the live HEAD instead of naming the old
         branch. */
      const repoOptions = repoState === null ? [] : repoState.repos.map((repo) => (
        repo.path === repoRoot && branches !== null ? Object.assign({}, repo, { branch: branches.branch }) : repo
      ))
      /* A linked worktree opened from the worktree view is a repository root
         the workspace scan never listed. Without a header entry the top bar
         kept naming the primary checkout while every branch and change below
         it came from the worktree. Append the current root as a transient
         option so the header names what the panel is actually showing. */
      let headerRepos = repoOptions
      if (repoRoot !== null && repoOptions.every((repo) => repo.path !== repoRoot)) {
        const origin = summary === null ? '' : summary.origin
        headerRepos = repoOptions.concat([{
          path: repoRoot,
          name: origin !== undefined && origin !== null && origin !== '' ? origin : baseNameOf(repoRoot),
          branch: branches === null ? null : branches.branch,
          worktree: true,
        }])
      }
      const dirty = summary === null ? 0 : summary.changes.staged.length + summary.changes.unstaged.length + summary.changes.untracked.length + summary.changes.conflicted.length
      /* Every path "Discard All Changes" will touch: staged and unstaged
         tracked paths (deduped) plus untracked. Conflicts are excluded. */
      const discardablePaths = summary === null ? [] : Array.from(new Set([
        ...summary.changes.staged.map((entry) => entry.path),
        ...summary.changes.unstaged.map((entry) => entry.path),
        ...summary.changes.untracked.map((entry) => entry.path),
      ]))
      const discardableUntracked = summary === null ? 0 : summary.changes.untracked.length

      /* Both header switchers are menu-driven now (see RepoSelect): the
         popovers reuse openMenuAt, so they clamp to the panel box and share
         the opaque, frosted menu surface instead of the OS select popup. */
      const openRepoMenu = useCallback((event) => {
        openPickerAt(event, 'repo')
      }, [openPickerAt])

      const openBranchSwitchMenu = useCallback((event) => {
        openPickerAt(event, 'branch')
      }, [openPickerAt])

      /* The overview toggle leads the top bar: it is the one control that stays
         put when the repository switcher disappears in "all repositories". */
      const toggleViewMode = () => {
        const next = allMode === true ? 'repo' : 'all'
        writeViewMode(next)
        setViewMode(next)
        /* The single-repository panes do not refresh while the overview is up,
           so re-read the current repository when coming back to it. */
        if (next === 'repo' && repoRoot !== null) void refresh()
      }
      const viewModeButton = E('button', {
        type: 'button',
        className: 'board-icon-btn board-icon-btn-small board-viewmode' + (allMode === true ? ' board-viewmode-on' : ''),
        title: t(allMode === true ? 'all.back' : 'all.show'),
        'data-view-mode': allMode === true ? 'all' : 'repo',
        onClick: toggleViewMode,
      },
        E(Icon, { name: 'grid', size: 13 }),
        E('span', { className: 'board-viewmode-label' }, t(allMode === true ? 'all.back' : 'all.show')))

      const repoTopBar = E('div', { className: 'board-topbar' },
        viewModeButton,
        E(RepoSelect, {
          t: t, repos: headerRepos, value: repoRoot,
          loading: repoState === null,
          onOpenMenu: openRepoMenu,
        }),
        branches === null || branches.local.length === 0 ? null : E('span', { className: 'board-select-wrap', title: branches.branch },
          E(Icon, { name: 'branch', size: 12 }),
          E('button', {
            type: 'button',
            className: 'board-select board-select-btn board-select-branch',
            title: branches.branch,
            onClick: openBranchSwitchMenu,
          },
            E('span', { className: 'board-repo-name', title: branches.branch }, branches.branch),
            E(Icon, { name: 'chevron', size: 12 }))),
        summary === null || summary.upstream === null ? null : E('span', { className: 'board-track' },
          summary.ahead > 0 ? E('span', { className: 'board-track-ahead' }, '↑' + summary.ahead) : null,
          summary.behind > 0 ? E('span', { className: 'board-track-behind' }, (summary.ahead > 0 ? ' ' : '') + '↓' + summary.behind) : null),
        operation === null ? null : E('span', { className: 'board-opchip', title: t('operation.hint') }, t('operation.' + operation)),
        E('button', {
          type: 'button', className: 'board-icon-btn board-icon-btn-small',
          title: t('undo.menu'),
          onClick: (event) => { void openUndoMenu(event) },
        }, E(Icon, { name: 'recent', size: 13 })),
        E('span', { className: 'board-topbar-spacer' }),
        busy ? E('span', { className: 'board-busy' }, t('status.busy')) : null)

      /* Overview header: the same toggle plus the roll-up count. Every control
         that acts on "the current repository" (switcher, branch, tracking,
         operation, undo) is gone here — those verbs belong to the cards. */
      const allTopBar = E('div', { className: 'board-topbar board-topbar-all' },
        viewModeButton,
        E('span', { className: 'board-all-count' },
          fill(t('all.summary'), { repos: String(allStats.repos), changes: String(allStats.changes) })),
        E('span', { className: 'board-topbar-spacer' }),
        busy ? E('span', { className: 'board-busy' }, t('status.busy')) : null)

      const topBar = allMode === true ? allTopBar : repoTopBar

      /* Named git failures get a sentence that says what to do; the raw git
         output stays one hover away in the title. The two recoverable ones
         (push rejected, ff-only divergence) also offer the exact next action:
         Sync = pull with merge, then push again. */
      const errorHint = errorCode === 'push-rejected' ? t('error.pushRejected')
        : errorCode === 'pull-diverged' ? t('error.pullDiverged')
          : errorCode === 'pull-conflict' ? t('error.pullConflict')
            : errorCode === 'pull-dirty' ? t('error.pullDirty')
              : null
      const syncFromBanner = () => {
        setError(null)
        setErrorCode(null)
        void (async () => {
          const pulled = await run('pull', { mode: 'merge' })
          if (pulled !== undefined) await run('push', { confirm: true })
        })()
      }
      const localizeHostError = (raw) => {
        if (typeof raw !== 'string' || raw === '' || t('title') !== 'Git 面板') return raw
        if (/contains invalid characters/i.test(raw)) return '名称包含无效字符（不能含空格或控制字符）'
        if (/^(?:sessionId|cwd|checkpointId|path|paths)\s+is required\b/i.test(raw)) return '请求参数缺失（如刚更新插件，请重启 DSH 宿主）：' + raw
        if (/must not be empty|^(?:message|name|branch|tag|remote|url|target|from|to|ref|upstream)\b.*\bis required\b/i.test(raw)) return '输入内容不能为空'
        if (/nothing to describe/i.test(raw)) return '没有可生成提交信息的改动，请先修改或暂存文件'
        if (/lock files or binary files/i.test(raw)) return '当前只有锁文件或二进制改动，无法生成提交信息'
        if (/already being written/i.test(raw)) return '正在生成提交信息，请稍候'
        if (/no model route|no served models/i.test(raw)) return '未配置可用模型，请先在会话或设置中选择模型'
        if (/not a git repository/i.test(raw)) return '当前目录不是 Git 仓库'
        if (/already exists/i.test(raw)) return '目标分支或标签已存在'
        if (/non-fast-forward|\[rejected\]/i.test(raw)) return '推送被远端拒绝（非快进更新），请先拉取合并远端变更'
        if (/Authentication failed|could not read Username/i.test(raw)) return '远端鉴权失败，请检查 Git 凭据或 SSH 密钥'
        if (/Could not resolve host|Failed to connect/i.test(raw)) return '无法连接远程仓库，请检查网络或代理设置'
        return raw
      }
      const displayError = errorHint !== null ? errorHint : localizeHostError(error)
      const banner = error === null ? null : E('div', { className: 'board-banner' },
        E('span', { className: 'board-banner-text', title: error }, displayError),
        errorHint !== null && (errorCode === 'push-rejected' || errorCode === 'pull-diverged')
          ? E('button', { type: 'button', className: 'board-link', onClick: syncFromBanner }, t('more.sync'))
          : null,
        E('button', { type: 'button', className: 'board-link', onClick: () => { setError(null); setErrorCode(null) } }, t('error.dismiss')))

      const noteBanner = note === null ? null : E('div', { className: 'board-note' },
        E('span', { className: 'board-banner-text' }, note),
        E('button', { type: 'button', className: 'board-link', onClick: () => setNote(null) }, t('error.dismiss')))

      /* A multi-step Git operation owns the worktree until it is finished or
         aborted. Keep that state visible even after an editor is closed, and
         enable Continue only once every unmerged path has been staged. */
      const activeOp = summary === null || summary.operation === undefined || summary.operation === null ? null : summary.operation
      const cxCanContinue = activeOp === 'merge' || activeOp === 'rebase' || activeOp === 'cherry-pick' || activeOp === 'revert'
      const activeConflicts = summary === null || summary.changes === undefined || !Array.isArray(summary.changes.conflicted) ? [] : summary.changes.conflicted
      const continueOperation = async () => {
        const operationName = cxOpName(t, activeOp)
        const data = await run('conflictContinue', {})
        if (data !== undefined) pushToast({ text: fill(t('cx.continueDone'), { operation: operationName }), icon: 'check', tone: 'ok', ttl: 6000 })
      }
      const opbar = activeOp === null || !cxCanContinue ? null : E('div', { className: 'dsp-opbar', 'data-git-operation': activeOp },
        E('span', { className: 'dsp-opbar-text' },
          fill(t(activeConflicts.length > 0 ? 'cx.opPending' : 'cx.opReady'), { operation: cxOpName(t, activeOp), n: activeConflicts.length })),
        activeConflicts.length > 0 ? E('button', {
          type: 'button', className: 'board-btn board-btn-small', disabled: busy,
          onClick: () => { setNavTab('changes'); setConflictPath(activeConflicts[0].path) },
        }, fill(t('cx.openConflicts'), { n: activeConflicts.length })) : null,
        E('button', {
          type: 'button', className: 'board-btn board-btn-small board-btn-primary', disabled: busy || activeConflicts.length > 0,
          title: activeConflicts.length > 0 ? fill(t('cx.pendingCount'), { n: activeConflicts.length }) : undefined,
          onClick: () => { void continueOperation() },
        }, fill(t('cx.continue'), { operation: cxOpName(t, activeOp) })),
        E('button', {
          type: 'button', className: 'board-btn board-btn-small', disabled: busy,
          onClick: () => setDialog({ kind: 'conflictAbort', operation: activeOp }),
        }, t('cx.abort')))


      const worktrees = summary !== null && Array.isArray(summary.worktrees) ? summary.worktrees : []

      const historyPane = E(HistoryList, {
            t: t, commits: commits, commitsLoaded: commitsLoaded, hasMore: hasMore, busy: busy, selectedHash: selectedHash,
            /* Read per render: the row Config subscription re-renders this
               component, so a settings-card change applies without a reload. */
            dateFormat: readDateFormat(),
            hideSearch: compact, pathFilter: pathFilter, openMenuAt: openMenuAt,
            branches: branches, scope: browseRev, onScopeChange: setHistoryScope,
            onPathFilter: (value) => setPathFilter(value),
            onSelect: (commit) => { void selectCommit(commit) },
            onMenu: commitMenu,
            onLoadMore: () => { void guard(() => loadCommits(commits.length)) },
            /* ---- multi-select (issue #13) ---- */
            pickedHashes: pickedCommits,
            onPicksChange: onCommitPicks,
            onSelectAll: (hashes) => onCommitPicks(new Set(hashes)),
            onKeyDown: onHistoryKeyDown,
            mergeAnchor: mergeAnchor,
            base: base,
            request: request,
          })

      /* Issue #43: the detail is a NON-MODAL side drawer over the list. The
         wrapper is pointer-transparent, so the list behind it stays mounted
         and usable; only the drawer itself takes clicks. Keeping HistoryList
         rendered is what preserves its filters, sort order and scroll offset
         when the drawer closes. */
      const commitDetailView = view === 'detail'
        ? E(CommitDetail, {
            t: t, detail: detail, selectedPath: selectedPath,
            onBack: closeDetail,
            onSelectFile: (file) => { setSelectedPath(file.path) },
            onOpenFile: (file) => {
              setSelectedPath(file.path)
              showDiff({
                hash: detail === null || detail === undefined ? undefined : detail.hash,
                subject: detail === null || detail === undefined ? '' : detail.subject,
                path: file.path,
              })
            },
            onFileMenu: detailFileMenu,
          })
        : null
      const detailOverlay = null

      /* Worktrees are a first-class view of the main pane, not an overlay:
         stack/compact host it as a sibling tab of history/diff, and columns
         swaps the middle history+diff split to it while tree and changes stay
         put. One element, mounted inside the normal pane shells below. */
      const worktreesPane = E(WorktreesPane, {
        t: t,
        worktrees: worktrees,
        busy: busy,
        onCreate: () => setDialog({ kind: 'worktreeAdd' }),
        onPrune: () => setDialog({ kind: 'worktreePrune' }),
        onOpen: pickRepo,
        onCopy: (path) => copyValues([path]),
        onRemove: (tree) => setDialog({ kind: 'worktreeRemove', tree: tree, force: false }),
      })

      /* The compact chrome renders the diff INSTEAD of the changes list (the
         narrow right column has no neighbour to show it beside), so it needs a
         filling variant; every other chrome keeps the 55%-tall split pane. */
      /* One extra view of the SAME diff in the right-hand dock. The inline pane
         stays mounted, so a reader can keep both open and switch freely; the
         button is a plain action, not a toggle. No dock → disabled with the
         reason on the wrapper (a native title on a disabled button is not
         reliably announced). */
      const sidebarBlocked = hasRightSidebar(props.ctx)
        ? (patchLoading === true ? t('diff.sidebar.loading') : null)
        : t('diff.sidebar.unavailable')
      const shownDiffPath = diffPath === null ? (selectedPath === null ? '' : selectedPath) : diffPath
      /* Every directory on the diff header is its own target: hovering shows
         the level, right-clicking offers the folder-scoped verbs (discard the
         whole subtree, add it to .gitignore). The accumulating prefix is the
         repo-relative path the host already understands. */
      const diffPathCrumbs = []
      const diffSegments = shownDiffPath === '' ? [] : shownDiffPath.split('/').filter((segment) => segment !== '')
      let diffPrefix = ''
      for (let index = 0; index < diffSegments.length; index += 1) {
        const segment = diffSegments[index]
        diffPrefix = diffPrefix === '' ? segment : diffPrefix + '/' + segment
        const prefix = diffPrefix
        const isFolder = index < diffSegments.length - 1
        if (index > 0) diffPathCrumbs.push(E('span', { className: 'board-diff-sep' }, '/'))
        diffPathCrumbs.push(E('span', {
          className: 'board-diff-seg',
          title: prefix,
          onContextMenu: (event) => { event.preventDefault(); diffPathMenu(event, prefix, isFolder) },
        }, segment))
      }
      const diffPaneOf = (fill) => patch === '' && patchLoading === false ? null : E('div', { className: 'board-diff-pane' + (fill === true ? ' board-diff-pane-fill' : ''), 'data-pane': 'diff', style: fill === true ? null : paneStyle('diff'), onContextMenu: onDiffPaneContextMenu },
        E('div', { className: 'board-diff-head' },
          E('span', { className: 'board-mono board-diff-path' }, diffPathCrumbs),
          diffContext !== null && diffContext.kind === 'checkpoint' ? null : E('span', { className: 'board-diff-action', title: sidebarBlocked === null ? t('diff.sidebar.open') : sidebarBlocked },
            E('button', {
              type: 'button',
              className: 'board-icon-btn',
              'aria-label': sidebarBlocked === null ? t('diff.sidebar.open') : sidebarBlocked,
              disabled: sidebarBlocked !== null,
              onClick: () => { openDiffInSidebar() },
            }, E(Icon, { name: 'panelRight', size: 14 }))),
          E('button', {
            type: 'button',
            className: 'board-icon-btn',
            title: t('toast.close'),
            onClick: () => { resetDiff(); setSelectedPath(null); setSplitTab('history') },
          }, E(Icon, { name: 'close', size: 12 }))),
        E(DiffBody, { patch: patch, loading: patchLoading, t: t, onActiveFile: setDiffPath }))
      const diffPane = diffPaneOf(false)

      /* ---------- rail (IDE-style left action strip) ---------- */

      const otherBranches = (branches === null ? [] : branches.local).filter((entry) => entry.head !== true)

      const pickBranchMenu = (event, kind) => {
        if (otherBranches.length === 0) { setNote(t('note.noBranches')); return }
        const current = branches === null ? '' : branches.branch
        const icon = kind === 'checkout' ? 'checkout' : kind === 'delete' ? 'trash' : 'compare'
        const tone = kind === 'delete' ? 'danger' : kind === 'compare' ? 'violet' : 'accent'
        openMenuAt(event, otherBranches.map((entry) => ({
          id: kind + ':' + entry.name,
          icon: icon,
          tone: tone,
          label: entry.name,
          run: () => {
            if (kind === 'checkout') { void run('checkout', { branch: entry.name }); return }
            if (kind === 'delete') { setDialog({ kind: 'deleteBranch', name: entry.name }); return }
            if (kind === 'merge') { setDialog({ kind: 'merge', branch: entry.name }); return }
            if (kind === 'rebase') { void run('rebase', { onto: entry.name }); if (current !== '') pushToast({ text: fill(t('toast.rebaseStarted'), { current: current, branch: entry.name }), icon: 'compare', tone: 'warn' }); return }
            void compareWith(current, entry.name)
          },
        })))
      }

      /* Remote branches (origin/main…): a flat menu, each entry pre-split into
         its remote and branch halves for the destructive confirm. */
      const remoteBranches = branches === null ? [] : branches.remote
      const pickRemoteBranchMenu = (event) => {
        if (remoteBranches.length === 0) { setNote(t('note.noBranches')); return }
        openMenuAt(event, remoteBranches.map((entry) => {
          const slash = entry.name.indexOf('/')
          const remote = slash >= 0 ? entry.name.slice(0, slash) : entry.name
          const branch = slash >= 0 ? entry.name.slice(slash + 1) : entry.name
          return {
            id: 'remote-delete:' + entry.name,
            icon: 'trash', tone: 'danger', danger: true,
            label: entry.name,
            run: () => setDialog({ kind: 'deleteRemoteBranch', remote: remote, branch: branch }),
          }
        }))
      }

      /* Remotes themselves, for "pull from" / "push to" style entries. */
      const remoteNames = branches == null ? [] : branches.remotes.map((entry) => entry.name === undefined ? String(entry) : entry.name)

      const showWorkingDiff = () => {
        const changes = summary === null ? null : summary.changes
        if (changes === null) return
        const order = [
          ['unstaged', changes.unstaged, false],
          ['staged', changes.staged, true],
          ['conflicted', changes.conflicted, false],
          ['untracked', changes.untracked, false],
        ]
        for (const entry of order) {
          if (entry[1].length > 0) { showDiff({ path: entry[1][0].path, staged: entry[2], untracked: entry[0] === 'untracked' }); return }
        }
        setNote(t('note.noChanges'))
      }

      useEffect(() => {
        if (revealRootRef.current === null) return
        if (revealRootRef.current !== repoRoot || summary === null) return
        revealRootRef.current = null
        showWorkingDiff()
      }, [revealPending, repoRoot, summary])

      const stashMenu = (event) => {
        const count = summary === null ? 0 : summary.stashCount
        openMenuAt(event, [
          { id: 'stash-push', icon: 'stash', tone: 'violet', label: t('stash.push'), disabled: dirty === 0, reason: t('action.unavailable'), run: () => { void run('stashPush', { includeUntracked: true }) } },
          { id: 'stash-apply', icon: 'checkout', tone: 'accent', label: t('stash.apply'), disabled: count === 0, reason: t('action.unavailable'), run: () => { void run('stashApply', {}) } },
          { id: 'stash-drop', icon: 'trash', tone: 'danger', label: t('stash.drop'), danger: true, disabled: count === 0, reason: t('action.unavailable'), run: () => setDialog({ kind: 'stashDrop', ref: 'stash@{0}' }) },
          null,
          { id: 'stash-count', icon: 'tag', tone: 'secondary', label: fill(t('stash.count'), { n: count }), disabled: true, run: () => {} },
        ])
      }

      /* favorites/toggleFavoriteBranch live above branchMenu: a useCallback dep array is evaluated during render. */
      const headBranch = branches === null ? '' : branches.branch
      const tracked = summary !== null && summary.upstream !== null
      const stashCount = summary === null ? 0 : summary.stashCount
      const reason = t('action.unavailable')

      /* VS Code-style "..." menu — the SCM title menu: view mode, sort, sync,
         changes, branch/stash/tag shortcuts, and the Git-output view at the
         bottom. Every entry reuses the very handlers the rail rows and group
         heads already run, so the menu can never disagree with them. */
      /* The ⋯ menu, restructured to the FULL VS Code SCM ▸ tree (issue: the
         flat 22-item list ignored the submenu anatomy the user asked for).
         Groups are real submenus now (ContextMenu.items[]); every entry maps
         onto an action that already exists elsewhere in the panel, and the
         few new backend verbs (rebaseAbort / remoteAdd / remoteRemove /
         branchDeleteRemote / tagDeleteRemote / pushTags / stashClear) back
         their VS Code counterparts one-to-one. */
      const moreMenu = (event) => {
        const tagCount = branches === null || Array.isArray(branches.tags) !== true ? 0 : branches.tags.length
        const stageable = summary === null ? [] : summary.changes.unstaged.concat(summary.changes.untracked)
        const stagedPaths = summary === null ? [] : summary.changes.staged.map((entry) => entry.path)
        const allChangePaths = stagedPaths.concat(stageable.map((entry) => entry.path))
        const sort = (key) => () => setSortKey(key)
        const operation = summary === null ? null : summary.operation
        const pickRemote = (run) => (ev) => openMenuAt(ev, remoteNames.map((name) => ({
          id: 'remote:' + name, icon: 'fetch', tone: 'violet', label: name,
          run: () => run(name),
        })))
        const pickStash = (verb) => async (ev) => {
          try {
            const data = await request('stashList', base)
            const list = Array.isArray(data.stashes) ? data.stashes : []
            if (list.length === 0) { setNote(t('stash.none')); return }
            openMenuAt(ev, list.map((entry) => ({
              id: 'stash:' + entry.ref, icon: 'stash', tone: 'violet',
              label: entry.ref + ' · ' + entry.subject,
              run: () => { void run('stashApply', { ref: entry.ref, pop: verb === 'pop' }) },
            })))
          } catch (error) { void error }
        }
        openMenuAt(event, [
          /* —— view (VS Code: 以列表形式查看 / 查看和排序 ▸) —— */
          { id: 'view-flat', icon: 'commit', tone: 'secondary', label: t('changes.groupFlat'), active: groupBy === 'flat', run: () => setGroupBy('flat') },
          { id: 'view-dir', icon: 'folder', tone: 'secondary', label: t('changes.groupDir'), active: groupBy === 'dir', run: () => setGroupBy('dir') },
          { id: 'view-sort', icon: 'compare', tone: 'secondary', label: t('more.sort'), items: [
            { id: 'sort-git', label: t('more.sortGit'), active: sortKey === 'git', run: sort('git') },
            { id: 'sort-path', label: t('more.sortPath'), active: sortKey === 'path', run: sort('path') },
            { id: 'sort-name', label: t('more.sortName'), active: sortKey === 'name', run: sort('name') },
            { id: 'sort-status', label: t('more.sortStatus'), active: sortKey === 'status', run: sort('status') },
            null,
            /* The old header toggles live here now (v0.16.1): fold/unfold need
               the directory map, which only exists when grouping is on. */
            { id: 'view-expand', label: t('changes.expandAll'), disabled: groupBy !== 'dir', reason, run: () => setFoldedDirs({}) },
            { id: 'view-fold', label: t('changes.foldAll'), disabled: groupBy !== 'dir', reason, run: () => {
              const next = {}
              const changes = summary === null ? null : summary.changes
              if (changes !== null) {
                const groups = [['conflicted', changes.conflicted], ['staged', changes.staged], ['unstaged', changes.unstaged], ['untracked', changes.untracked], ['ignored', changes.ignored === undefined ? [] : changes.ignored]]
                for (const pair of groups) {
                  /* Fold every node of the compressed tree — the ids come from
                     the same builder the renderer uses, so single-chain nodes
                     ("a/b/c") fold exactly where they render (v0.18.6). */
                  const forest = buildDirForest(pair[1], pair[0])
                  if (forest.rootFiles.length > 0) next[pair[0] + '|/'] = true
                  for (const id of forest.ids) next[id] = true
                }
              }
              setFoldedDirs(next)
            } },
            null,
            { id: 'view-ignored', label: t('changes.showIgnored'), active: showIgnored === true, run: () => setShowIgnored(showIgnored !== true) },
          ] },
          null,
          /* —— top-level sync (VS Code header row) —— */
        { id: 'mm-pull', icon: 'pull', tone: 'accent', label: t('toolbar.pull'), disabled: remoteReady !== true || tracked !== true || blocked, reason, run: () => setDialog({ kind: 'pull' }) },
          { id: 'mm-push', icon: 'push', tone: 'success', label: t('toolbar.push'), disabled: remoteReady !== true || blocked, reason, run: () => setDialog({ kind: 'push' }) },
          { id: 'mm-clone', icon: 'plus', tone: 'secondary', label: t('more.clone'), run: () => setDialog({ kind: 'clone' }) },
          { id: 'mm-checkout', icon: 'checkout', tone: 'accent', label: t('action.checkout') + '...', disabled: otherBranches.length === 0 || blocked, reason, run: (ev) => pickBranchMenu(ev, 'checkout') },
          { id: 'mm-fetch', icon: 'fetch', tone: 'cyan', label: t('toolbar.fetch'), disabled: remoteReady !== true, reason, run: () => { void run('fetch', { prune: true }) } },
          null,
          /* —— SCM ▸ Commit ▸ —— */
          { id: 'sub-commit', icon: 'commit', tone: 'accent', label: t('more.commitGroup'), items: [
            { id: 'c-staged', label: t('more.commitStaged'), disabled: stagedPaths.length === 0, reason, run: () => setDialog({ kind: 'commitMsg', all: false, amend: false, sign: false }) },
            { id: 'c-all', label: t('more.commitAll'), disabled: allChangePaths.length === 0, reason, run: () => setDialog({ kind: 'commitMsg', all: true, amend: false, sign: false }) },
            null,
            { id: 'c-undo', label: t('more.undoCommit'), disabled: commits.length === 0 || blocked, reason, run: () => setDialog({ kind: 'undoCommit' }) },
            { id: 'c-abort', label: t('more.rebaseAbort'), disabled: operation !== 'rebase', reason, run: () => { void run('rebaseAbort', {}) } },
            { id: 'c-merge-abort', label: t('more.mergeAbort'), disabled: operation !== 'merge', reason, run: () => { void run('mergeAbort', {}) } },
            null,
            { id: 'c-staged-amend', label: t('more.commitStagedAmend'), disabled: stagedPaths.length === 0 || commits.length === 0, reason, run: () => setDialog({ kind: 'commitMsg', all: false, amend: true, sign: false }) },
            { id: 'c-all-amend', label: t('more.commitAllAmend'), disabled: allChangePaths.length === 0 || commits.length === 0, reason, run: () => setDialog({ kind: 'commitMsg', all: true, amend: true, sign: false }) },
            null,
            { id: 'c-staged-sign', label: t('more.commitStagedSign'), disabled: stagedPaths.length === 0, reason, run: () => setDialog({ kind: 'commitMsg', all: false, amend: false, sign: true }) },
            { id: 'c-all-sign', label: t('more.commitAllSign'), disabled: allChangePaths.length === 0, reason, run: () => setDialog({ kind: 'commitMsg', all: true, amend: false, sign: true }) },
          ] },
          /* —— SCM ▸ Changes ▸ —— */
          { id: 'sub-changes', icon: 'file', tone: 'secondary', label: t('more.changesGroup'), items: [
            { id: 'ch-stage', label: t('changes.stageAll'), disabled: stageable.length === 0, reason, run: () => { void run('stage', { paths: stageable.map((entry) => entry.path) }) } },
            { id: 'ch-unstage', label: t('changes.unstageAll'), disabled: stagedPaths.length === 0, reason, run: () => { void run('unstage', { paths: stagedPaths }) } },
            null,
            { id: 'ch-discard', label: t('more.discardAll'), danger: true, disabled: discardablePaths.length === 0, reason, run: () => setDialog({ kind: 'discardAll' }) },
          ] },
          /* —— SCM ▸ Pull, Push ▸ —— */
          { id: 'sub-pullpush', icon: 'pull', tone: 'accent', label: t('more.pullpushGroup'), items: [
            { id: 'pp-sync', label: t('more.sync'), disabled: remoteReady !== true || tracked !== true || blocked, reason, run: () => { void (async () => { await run('pull', { mode: 'merge' }); await run('push', { confirm: true }) })() } },
            { id: 'pp-sync-rebase', label: t('more.syncRebase'), disabled: remoteReady !== true || tracked !== true || blocked, reason, run: () => { void (async () => { await run('pull', { mode: 'rebase' }); await run('push', { confirm: true }) })() } },
            null,
        { id: 'pp-pull', label: t('toolbar.pull'), disabled: remoteReady !== true || tracked !== true || blocked, reason, run: () => setDialog({ kind: 'pull' }) },
            { id: 'pp-pull-rebase', label: t('more.pullRebase'), disabled: remoteReady !== true || tracked !== true || blocked, reason, run: () => { void run('pull', { mode: 'rebase' }) } },
            { id: 'pp-pull-from', label: t('more.pullFrom'), disabled: remoteNames.length === 0, reason, run: pickRemote((name) => { void run('pull', { mode: 'merge', remote: name }) }) },
            null,
            { id: 'pp-push', label: t('toolbar.push'), disabled: remoteReady !== true || blocked, reason, run: () => setDialog({ kind: 'push' }) },
            { id: 'pp-push-force', label: t('more.pushForce'), danger: true, disabled: remoteReady !== true || blocked, reason, run: () => setDialog({ kind: 'pushForce' }) },
            { id: 'pp-push-to', label: t('more.pushTo'), disabled: remoteNames.length === 0 || blocked, reason, run: pickRemote((name) => { void run('push', { remote: name, confirm: true }) }) },
            null,
            { id: 'pp-fetch', label: t('toolbar.fetch'), disabled: remoteReady !== true, reason, run: () => { void run('fetch', { prune: true }) } },
            { id: 'pp-fetch-all', label: t('more.fetchAll'), disabled: remoteNames.length === 0, reason, run: () => { void run('fetch', { all: true, prune: true }) } },
          ] },
          /* —— SCM ▸ Branch ▸ —— */
          { id: 'sub-branch', icon: 'branch', tone: 'secondary', label: t('more.branchGroup'), items: [
            { id: 'br-merge', label: t('action.mergeIntoCurrent'), disabled: otherBranches.length === 0 || blocked, reason, run: (ev) => pickBranchMenu(ev, 'merge') },
            { id: 'br-rebase', label: t('action.rebaseCurrentOnto'), disabled: otherBranches.length === 0 || blocked, reason, run: (ev) => pickBranchMenu(ev, 'rebase') },
            null,
            { id: 'br-new', label: t('toolbar.newBranch'), disabled: blocked, reason, run: () => setDialog({ kind: 'newBranch' }) },
            null,
            { id: 'br-rename', label: t('action.rename'), disabled: headBranch === '' || blocked, reason, run: () => setDialog({ kind: 'renameBranch', from: headBranch }) },
            { id: 'br-delete', label: t('action.delete'), danger: true, disabled: otherBranches.length === 0, reason, run: (ev) => pickBranchMenu(ev, 'delete') },
            { id: 'br-delete-remote', label: t('more.deleteRemoteBranch'), danger: true, disabled: remoteBranches.length === 0 || blocked, reason, run: (ev) => pickRemoteBranchMenu(ev) },
            null,
            { id: 'br-publish', label: t('more.publish'), disabled: remoteReady !== true || tracked === true || blocked, reason, run: () => { void run('push', { setUpstream: true, confirm: true }) } },
            /* Upstream management for the CURRENT branch (issue #18): same
               verbs as the branch-row menu, reachable without selecting a
               branch first. Submenu built inside run() like rm-remove. */
            { id: 'br-upstream', label: t('more.setUpstreamHead'), icon: 'fetch', tone: 'cyan', disabled: headBranch === '' || remoteBranches.length === 0 || blocked, reason, run: (ev) => openMenuAt(ev, remoteBranches.map((remoteEntry) => ({
              id: 'head-upstream:' + remoteEntry.name,
              icon: 'fetch', tone: 'cyan',
              label: remoteEntry.name,
              active: summary.upstream === remoteEntry.name,
              run: () => { void run('branch-upstream', { branch: headBranch, upstream: remoteEntry.name }) },
            }))) },
            { id: 'br-unset-upstream', label: t('more.unsetUpstreamHead'), icon: 'undo', tone: 'secondary', disabled: headBranch === '' || tracked !== true || blocked, reason, run: () => { void run('branch-upstream', { branch: headBranch, unset: true }) } },
          ] },
          /* —— SCM ▸ Remote ▸ —— */
          { id: 'sub-remote', icon: 'fetch', tone: 'violet', label: t('more.remoteGroup'), items: [
            { id: 'rm-add', label: t('more.addRemote'), run: () => setDialog({ kind: 'remoteAdd' }) },
            { id: 'rm-remove', label: t('more.removeRemote'), danger: true, disabled: remoteNames.length === 0, reason, run: (ev) => openMenuAt(ev, remoteNames.map((name) => ({
              id: 'rm-del:' + name, icon: 'trash', tone: 'danger', danger: true, label: name,
              run: () => setDialog({ kind: 'remoteRemove', name: name }),
            }))) },
          ] },
          /* —— SCM ▸ Stash ▸ —— */
          { id: 'sub-stash', icon: 'stash', tone: 'violet', label: t('more.stashGroup'), items: [
            { id: 'st-push', label: t('more.stashTracked'), disabled: dirty === 0, reason, run: () => { void run('stashPush', {}) } },
            { id: 'st-push-all', label: t('stash.push'), disabled: dirty === 0, reason, run: () => { void run('stashPush', { includeUntracked: true }) } },
            { id: 'st-push-staged', label: t('more.stashStaged'), disabled: stagedPaths.length === 0, reason, run: () => { void run('stashPush', { staged: true }) } },
            null,
            { id: 'st-apply', label: t('stash.apply'), disabled: stashCount === 0, reason, run: () => { void run('stashApply', {}) } },
            { id: 'st-apply-pick', label: t('more.stashApplyPick'), disabled: stashCount === 0, reason, run: pickStash('apply') },
            null,
            { id: 'st-pop', label: t('more.stashPop'), disabled: stashCount === 0, reason, run: () => { void run('stashApply', { pop: true }) } },
            { id: 'st-pop-pick', label: t('more.stashPopPick'), disabled: stashCount === 0, reason, run: pickStash('pop') },
            null,
            { id: 'st-drop', label: t('more.stashDropAny'), danger: true, disabled: stashCount === 0, reason, run: (ev) => pickStash('drop')(ev) },
            { id: 'st-clear', label: t('more.stashClear'), danger: true, disabled: stashCount === 0, reason, run: () => setDialog({ kind: 'stashClear' }) },
          ] },
          /* —— SCM ▸ Tags ▸ —— */
          { id: 'sub-tags', icon: 'tag', tone: 'warn', label: t('more.tagGroup'), items: [
            { id: 'tg-new', label: t('action.newTagHere'), disabled: commits.length === 0, reason, run: () => setDialog({ kind: 'newTag' }) },
            { id: 'tg-delete', label: t('more.deleteTag'), danger: true, disabled: tagCount === 0, reason, run: () => setDialog({ kind: 'deleteTag' }) },
            { id: 'tg-delete-remote', label: t('more.tagDeleteRemote'), danger: true, disabled: tagCount === 0 || remoteNames.length === 0 || blocked, reason, run: () => setDialog({ kind: 'deleteRemoteTag' }) },
            null,
            { id: 'tg-push', label: t('more.pushTags'), disabled: tagCount === 0 || remoteNames.length === 0 || blocked, reason, run: () => setDialog({ kind: 'pushTags' }) },
          ] },
          null,
          { id: 'mm-git-output', icon: 'commit', tone: 'secondary', label: t('more.gitOutput'), run: () => { void openGitOutput() } },
        ])
      }
      const commitSettings = readCommitSettings()
      /* ---- checkpoint list toolbar: scope switch + usage + clear ---- */
      const checkpointStorage = checkpointsStorage
      const checkpointEngineKnown = checkpointStorage !== null && typeof checkpointStorage.engine === 'string' && checkpointStorage.engine !== ''
      const checkpointEngineLabel = checkpointEngineKnown === true
        ? t(checkpointStorage.engine.toLowerCase().indexOf('git') >= 0 ? 'checkpoints.engineShadowGit' : 'checkpoints.engineFiles')
        : null
      const checkpointStatText = checkpointStorage === null
        ? '—'
        : [checkpointEngineLabel, formatCheckpointBytes(typeof checkpointStorage.totalBytes === 'number' ? checkpointStorage.totalBytes : 0)].filter((part) => typeof part === 'string' && part !== '').join(' · ')
      const checkpointsToolbar = E('div', { className: 'board-cp-toolbar' },
        E('div', { className: 'board-seg board-cp-scope', role: 'tablist' },
          E('button', {
            type: 'button', role: 'tab', className: 'board-seg-item',
            'data-active': checkpointsScope === 'session' ? 'true' : 'false',
            'aria-selected': checkpointsScope === 'session' ? 'true' : 'false',
            disabled: hasActiveSession !== true,
            title: hasActiveSession === true ? undefined : t('checkpoints.noSession'),
            onClick: () => { if (hasActiveSession === true) setCheckpointsScope('session') },
          }, t('checkpoints.scope.session')),
          E('button', {
            type: 'button', role: 'tab', className: 'board-seg-item',
            'data-active': checkpointsScope === 'repo' ? 'true' : 'false',
            'aria-selected': checkpointsScope === 'repo' ? 'true' : 'false',
            onClick: () => setCheckpointsScope('repo'),
          }, t(nonGitWorkspace === true ? 'checkpoints.scope.workspace' : 'checkpoints.scope.repo'))),
        E('span', { className: 'board-topbar-spacer' }),
        E('span', { className: 'board-cp-stat', title: t('checkpoints.storageHint') }, checkpointStatText),
        E('button', {
          type: 'button', className: 'board-link board-link-danger board-cp-clear',
          disabled: checkpointClearing === true || checkpoints.length === 0,
          onClick: () => setCheckpointConfirmClear(true),
        }, checkpointClearing === true ? t('checkpoints.clearing') : t('checkpoints.clear')))
      const checkpointsClearBar = checkpointConfirmClear !== true ? null : E('div', { className: 'board-cp-confirm', role: 'alert' },
        E('span', { className: 'board-cp-confirm-text' }, t(checkpointsScope === 'session' && hasActiveSession === true
          ? 'checkpoints.clearConfirmSession'
          : (nonGitWorkspace === true ? 'checkpoints.clearConfirmWorkspace' : 'checkpoints.clearConfirmRepo'))),
        E('span', { className: 'board-topbar-spacer' }),
        E('button', {
          type: 'button', className: 'board-btn board-btn-small board-btn-danger',
          disabled: checkpointClearing === true,
          onClick: () => { void clearCheckpoints(false) },
        }, checkpointClearing === true ? t('checkpoints.clearing') : t('checkpoints.clearConfirm')),
        E('button', {
          type: 'button', className: 'board-btn board-btn-small',
          disabled: checkpointClearing === true,
          onClick: () => setCheckpointConfirmClear(false),
        }, t('confirm.cancel')))
      /* ---- session titles for repo-wide checkpoint headings ---- */
      const subscribeSessionsList = useCallback((onStoreChange) => {
        try {
          const sessions = ctxServiceOf(activeCtx, 'sessions')
          const list = sessions === undefined || sessions === null ? undefined : sessions.list
          if (list === undefined || list === null || typeof list.subscribe !== 'function') return () => {}
          const unsubscribe = list.subscribe(onStoreChange)
          return typeof unsubscribe === 'function' ? unsubscribe : () => {}
        } catch (error) { void error; return () => {} }
      }, [activeCtx])
      const readSessionsList = useCallback(() => {
        try {
          const sessions = ctxServiceOf(activeCtx, 'sessions')
          const list = sessions === undefined || sessions === null ? undefined : sessions.list
          if (list === undefined || list === null || typeof list.getSnapshot !== 'function') return EMPTY_SESSIONS_SNAPSHOT
          const snapshot = list.getSnapshot()
          return snapshot !== null && typeof snapshot === 'object' ? snapshot : EMPTY_SESSIONS_SNAPSHOT
        } catch (error) { void error; return EMPTY_SESSIONS_SNAPSHOT }
      }, [activeCtx])
      const sessionsListSnapshot = React.useSyncExternalStore(subscribeSessionsList, readSessionsList, () => EMPTY_SESSIONS_SNAPSHOT)
      const sessionTitleFor = (sid) => {
        const byId = sessionsListSnapshot !== null && typeof sessionsListSnapshot === 'object' ? sessionsListSnapshot.byId : null
        const entry = byId !== null && byId !== undefined && typeof byId === 'object' && typeof sid === 'string' ? byId[sid] : undefined
        if (entry === null || entry === undefined || typeof entry !== 'object') return ''
        if (typeof entry.displayTitle === 'string' && entry.displayTitle !== '') return entry.displayTitle
        return typeof entry.title === 'string' ? entry.title : ''
      }
      const openCheckpointSession = useCallback((targetSid, targetCwd) => {
        if (typeof targetSid !== 'string' || targetSid === '') return
        /* Survive a remount caused by the session switch: stay on checkpoints
           and keep the repo-wide scope the user clicked from. */
        rememberedCpNav = { scope: checkpointsScope, changesMode, at: Date.now() }
        if (props.mainView !== true) {
          let queued = false
          try {
            const betterSidebar = ctxServiceOf(activeCtx, 'betterSidebar')
            if (betterSidebar !== undefined && betterSidebar !== null && typeof betterSidebar.openTab === 'function') {
              betterSidebar.openTab({ type: TAB_ID, target: 'right' }, { sessionId: targetSid, cwd: targetCwd })
              queued = true
            }
          } catch (error) { void error }
          try {
            if (queued === true) requestPanelReveal(targetSid, targetCwd)
            else if (activeCtx !== undefined && activeCtx !== null) openGitPanel(activeCtx, targetSid, targetCwd, targetCwd)
          } catch (error) { void error }
        }
        const workspace = ctxServiceOf(activeCtx, 'uiWorkspace')
        if (typeof workspace?.openSession === 'function') workspace.openSession(targetSid)
        else ctxServiceOf(activeCtx, 'sessions')?.open?.(targetSid)
      }, [activeCtx, checkpointsScope, changesMode, props.mainView])
      const renderCheckpointItem = (cp) => {
                const expanded = expandedCheckpointId === cp.id
                const files = checkpointFiles[cp.id]
                const filesLoading = checkpointFilesLoading[cp.id] === true
                const busyKind = checkpointBusy !== null && checkpointBusy.id === cp.id ? checkpointBusy.kind : null
                const isBusy = busyKind !== null
                const inCurrentSession = hasActiveSession === true && cp.sessionId === sessionId
                const summaryText = (cp.messageText || '').trim().replace(/\s+/g, ' ')
                const changedCount = typeof cp.changedCount === 'number' ? cp.changedCount : 0
                return E('div', { className: 'board-cp-item', key: cp.id, 'data-expanded': expanded ? 'true' : 'false' },
                  E('div', { className: 'board-cp-head', onClick: () => toggleCheckpoint(cp) },
                    E('span', { className: 'board-chevron' + (expanded ? ' board-chevron-open' : '') }, E(Icon, { name: 'chevron', size: 12 })),
                    E('span', { className: 'board-cp-turn' }, fill(t('checkpoints.turn'), { n: cp.turn })),
                    E('span', { className: 'board-cp-msg', title: summaryText }, summaryText || '—'),
                    typeof cp.sizeBytes === 'number' && cp.sizeBytes > 0 ? E('span', { className: 'board-cp-badge' }, formatCheckpointBytes(cp.sizeBytes)) : null,
                    E('span', { className: 'board-cp-badge' }, fill(t('checkpoints.filesN'), { n: changedCount }))),
                  expanded ? E('div', { className: 'board-cp-body' },
                    E('div', { className: 'board-cp-actions' },
                      summary === null || nonGitWorkspace === true ? null : E('button', {
                        type: 'button',
                        className: 'board-btn board-btn-small',
                        disabled: isBusy || changedCount === 0,
                        onClick: () => { void stageCheckpointTurn(cp) },
                      }, busyKind === 'stage' ? t('checkpoints.stageBusy') : t('checkpoints.stageTurn')),
                      E('button', {
                        type: 'button',
                        className: 'board-btn board-btn-small',
                        disabled: isBusy || changedCount === 0,
                        onClick: () => { void restoreCheckpointFiles(cp) },
                      }, busyKind === 'restore' ? t('checkpoints.restoreBusy') : t('checkpoints.restoreFiles')),
                      E('button', {
                        type: 'button',
                        className: 'board-btn board-btn-small',
                        disabled: isBusy || changedCount === 0,
                        onClick: () => { void copyCheckpointPatch(cp) },
                      }, busyKind === 'copy' ? t('checkpoints.copyBusy') : t('checkpoints.copyPatch')),
                      E('button', {
                        type: 'button',
                        className: 'board-btn board-btn-small board-btn-danger',
                        disabled: isBusy || inCurrentSession !== true,
                        title: inCurrentSession === true ? undefined : t('checkpoints.rewindOtherSession'),
                        onClick: () => { void rewindCheckpointTurn(cp) },
                      }, busyKind === 'rewind' ? t('checkpoints.rewindBusy') : t('checkpoints.rewind')),
                      E('button', {
                        type: 'button',
                        className: 'board-btn board-btn-small board-btn-danger',
                        disabled: isBusy,
                        onClick: () => { void deleteCheckpoint(cp) },
                      }, busyKind === 'delete' ? t('checkpoints.deleteBusy') : t('checkpoints.delete'))),
                    filesLoading === true
                      ? E('div', { className: 'board-cp-note' }, t('checkpoints.loading'))
                      : !Array.isArray(files) || files.length === 0
                        ? E('div', { className: 'board-cp-note' }, t('checkpoints.noChanges'))
                        : E('div', { className: 'board-cp-files' },
                            files.map((file) => E('div', { key: file.path, className: 'board-cp-file-row' },
                              E('button', {
                                type: 'button',
                                className: 'board-cp-file' + (selectedPath === file.path && diffContext && diffContext.checkpointId === cp.id ? ' board-cp-file-active' : ''),
                                onClick: () => { void openCheckpointDiff(cp, file) },
                              },
                                E('span', { className: 'board-cp-kind', 'data-kind': file.change }, t('checkpoints.' + (file.change === 'added' || file.change === 'modified' || file.change === 'deleted' ? file.change : 'changed'))),
                                E('span', { className: 'board-cp-path', title: file.path }, file.path),
                                file.exists === false ? E('span', { className: 'board-cp-missing' }, t('checkpoints.missing')) : null),
                              E('button', {
                                type: 'button',
                                className: 'board-link board-cp-restore',
                                disabled: isBusy,
                                title: t('checkpoints.restoreFile'),
                                onClick: (event) => { event.stopPropagation(); void restoreCheckpointFiles(cp, [file.path]) },
                              }, busyKind === 'restore' ? t('checkpoints.restoreBusy') : t('checkpoints.restoreFile')))))) : null)
      }
      const checkpointNodes = checkpointsScope === 'repo'
        ? groupConsecutiveCheckpoints(checkpoints).map((group) => {
            const rawTitle = sessionTitleFor(group.sessionId).trim()
            const titleText = rawTitle !== '' ? rawTitle : (group.sessionId !== '' ? group.sessionId.slice(0, 8) : t('checkpoints.untitledSession'))
            const groupCwd = (group.items[0] && group.items[0].cwd) || rollbackCwd
            return E('div', { className: 'board-cp-session-group', key: group.key },
              E('button', {
                type: 'button',
                className: 'board-cp-session-head',
                title: t('checkpoints.openSession'),
                onClick: () => { openCheckpointSession(group.sessionId, groupCwd) },
              },
                E('span', { className: 'board-cp-session-glyph', 'aria-hidden': 'true' }, E(Icon, { name: 'workbench', size: 12 })),
                E('span', { className: 'board-cp-session-title' }, titleText),
                group.sessionId === checkpointsSessionId ? E('span', { className: 'board-cp-session-cur' }, t('checkpoints.currentSessionTag')) : null,
                E('span', { className: 'board-cp-session-count' }, fill(t('checkpoints.groupTurns'), { n: group.items.length }))),
              group.items.map(renderCheckpointItem))
          })
        : checkpoints.map(renderCheckpointItem)
      const checkpointsBody = E('div', { className: 'board-cp-list' },
        checkpointsToolbar,
        checkpointsClearBar,
        checkpointsLoading === true && checkpoints.length === 0
          ? E('div', { className: 'board-empty' }, t('checkpoints.loading'))
          : checkpoints.length === 0
            ? E('div', { className: 'board-empty' }, t(checkpointsScope === 'session' && hasActiveSession === true
              ? 'checkpoints.empty'
              : (nonGitWorkspace === true ? 'checkpoints.emptyWorkspace' : 'checkpoints.emptyRepo')))
            : checkpointNodes)
      /* ---- non-Git workspace: the session-history checkpoint view ----
         A workspace with no Git checkout still owns its conversation
         checkpoints. The thin header names the view and rescans on demand so a
         later `git init` in this directory flips the panel back to the full
         Git chrome; the body is the checkpoint list plus the same inline diff
         preview (no repository object needed). */
      const initWorkspaceRepo = async () => {
        if (typeof cwd !== 'string' || cwd === '' || initBusy === true) return
        setInitBusy(true)
        setError(null)
        setErrorCode(null)
        try {
          await request('repoInit', { cwd: cwd })
          clearPaintRepos(cwd)
          pushToast({ text: t('repo.initDone'), icon: 'repo', tone: 'success' })
          setRepoScanBusy(true)
          setTick((value) => value + 1)
          notifyBranchSwitched(sessionId, cwd, 'panel')
        } catch (caught) {
          setError(caught instanceof Error ? caught.message : String(caught))
          setErrorCode(caught !== null && typeof caught === 'object' ? caught.code || null : null)
        } finally {
          setInitBusy(false)
        }
      }
      const removeGitRepo = async (repo) => {
        if (repo === null || repo === undefined || typeof repo.path !== 'string' || repo.path === '') return
        setError(null)
        setErrorCode(null)
        try {
          await request('repoRemoveGit', { cwd: cwd || repo.path, repoRoot: repo.path, confirm: true })
          forgetManualRepo(sessionId, repo.path)
          clearPaintRepos(cwd)
          if (repo.path === repoRoot) setRepoRoot(null)
          pushToast({ text: fill(t('all.removeGitDone'), { name: repo.name || repo.path }), icon: 'trash', tone: 'warn' })
          setRepoScanBusy(true)
          setTick((value) => value + 1)
          notifyBranchSwitched(sessionId, repo.path, 'panel')
        } catch (caught) {
          setError(caught instanceof Error ? caught.message : String(caught))
          setErrorCode(caught !== null && typeof caught === 'object' ? caught.code || null : null)
        }
      }
      const standaloneHeader = E('div', { className: 'board-topbar board-standalone-bar' },
        E('span', { className: 'board-standalone-glyph', 'aria-hidden': 'true' }, E(Icon, { name: 'recent', size: 14 })),
        E('span', { className: 'board-standalone-title' }, t('checkpoints.standaloneTitle')),
        E('span', { className: 'board-topbar-spacer' }),
        typeof cwd === 'string' && cwd !== '' ? E('button', {
          type: 'button',
          className: 'board-btn board-btn-small board-standalone-init',
          title: t('repo.initHint'),
          'data-action': 'init-git-repo',
          disabled: initBusy === true || repoScanBusy === true,
          onClick: () => { void initWorkspaceRepo() },
        }, E(Icon, { name: 'repo', size: 12 }), E('span', null, initBusy === true ? t('repo.initBusy') : t('repo.init'))) : null,
        E('button', {
          type: 'button',
          className: 'board-icon-btn board-icon-btn-small' + (repoScanBusy === true ? ' board-spin' : ''),
          title: t('toolbar.refresh'),
          'aria-label': t('toolbar.refresh'),
          'data-action': 'session-history-refresh',
          disabled: repoScanBusy === true,
          onClick: () => { setRepoScanBusy(true); setTick((value) => value + 1) },
        }, E(Icon, { name: 'refresh', size: 14 })))
      const standaloneDiffPane = diffPaneOf(true)
      const standaloneBody = E('div', { className: 'board-body board-body-standalone', ref: bodyRef },
        E('div', { className: 'board-standalone-list' }, checkpointsBody),
        standaloneDiffPane === null ? null : E('div', { className: 'board-standalone-diff' }, standaloneDiffPane))
      const changesPane = E(ChangesPanel, {
        t: t, ctx: props.ctx, summary: summary, busy: busy, compact: compact, hideHeader: compact,
        changesMode: changesMode, onChangesMode: setChangesMode, checkpointsCount: checkpoints.length, checkpointsBody: checkpointsBody,
        prefillRef: commitPrefillRef,
        groupBy: groupBy, sortKey: sortKey, onGroupBy: setGroupBy,
        foldedDirs: foldedDirs, onFoldedDirs: setFoldedDirs,
        onMoreMenu: moreMenu,
        request: request, cwd: cwd, sessionId: sessionId, commitSettings: commitSettings, base: base,
        showIgnored: showIgnored,
        onToggleIgnored: () => setShowIgnored((value) => !value),
        // Commit-and-push carries the confirm flag with it: the button already
        // says exactly what it will publish, so the host guard is satisfied by
        // the click itself rather than by a second dialog.
        onCommit: (message, amend, push) => run('commit', { message: message, amend: amend, push: push === true, confirm: push === true }),
        onStage: (item) => { void run('stage', { paths: [item.path] }) },
        onUnstage: (item) => { void run('unstage', { paths: [item.path] }) },
        onStageAll: (entries) => { void run('stage', { paths: entries.map((entry) => entry.path) }) },
        onUnstageAll: () => { void run('unstage', { paths: (summary === null ? [] : summary.changes.staged).map((entry) => entry.path) }) },
        onDiscard: (item, group) => setDialog({ kind: 'discard', item: item, group: group }),
        onDiff: (item, group) => {
          if (group === 'conflicted') { setNavTab('changes'); setConflictPath(item.path); return }
          showDiff({ path: item.path, staged: group === 'staged', untracked: group === 'untracked' })
        },
        onChangeMenu: changeMenu,
        onFolderMenu: folderMenu,
        /* ---- multi-select (issue #13) ---- */
        selection: changeSelection,
        onSelectionChange: onChangeSelection,
        anchorRef: changeAnchor,
        onBulkStage: bulkStageChanges,
        onBulkUnstage: bulkUnstageChanges,
        onBulkDiscard: openDiscardManyDialog,
        onCopySelection: copyChangeSelection,
        onKeyDown: onChangesKeyDown,
      })

      /* --- Rail acts on the branch-tree selection (v0.18.5) -------------------
         The tree reports its picks up; the rail resolves them back to live
         entries so "select main, press pull" pulls MAIN, not HEAD. With no
         selection every button keeps its old HEAD-oriented behaviour. */
      const pickedBranchEntries = () => {
        const out = []
        if (branches === null || branchPicks.size === 0) return out
        for (const key of branchPicks) {
          const colon = key.indexOf(':')
          const kind = key.slice(0, colon)
          const name = key.slice(colon + 1)
          if (kind === 'local') { const entry = branches.local.find((x) => x.name === name); if (entry !== undefined) out.push({ kind: 'local', name: name, entry: entry }) }
          else if (kind === 'remote') { const entry = branches.remote.find((x) => x.name === name); if (entry !== undefined) out.push({ kind: 'remote', name: name, entry: entry }) }
          else { const entry = branches.tags.find((x) => x.name === name); if (entry !== undefined) out.push({ kind: 'tag', name: name, entry: entry }) }
        }
        return out
      }
      /* "Pull" a branch that is NOT checked out: git pull would merge into
         HEAD, so a non-HEAD branch is fast-forwarded in place via a refspec
         fetch (`git fetch origin name:name` — git refuses a non-ff update,
         which is exactly the safety we want). run() never throws (the guard
         turns failures into the error banner), so one bad branch does not
         abort the rest of the batch. */
      const pullPickedBranches = async (picked) => {
        for (const item of picked) {
          if (item.kind !== 'local') continue
          if (item.entry.head === true) { await run('pull', { mode: 'merge' }); continue }
          const upstream = item.entry.upstream
          if (upstream === null || upstream === undefined || upstream === '') continue
          const slash = upstream.indexOf('/')
          const remote = slash >= 0 ? upstream.slice(0, slash) : upstream
          await run('fetch', { remote: remote, branch: item.name + ':' + item.name })
        }
      }
      const fetchPickedRefs = async (picked) => {
        for (const item of picked) {
          if (item.kind === 'remote') { await run('fetch', { remote: item.name, prune: true }); continue }
          if (item.kind !== 'local') continue
          const upstream = item.entry.upstream
          if (upstream === null || upstream === undefined || upstream === '') continue
          const slash = upstream.indexOf('/')
          const remote = slash >= 0 ? upstream.slice(0, slash) : upstream
          await run('fetch', { remote: remote, branch: item.name + ':' + item.name })
        }
      }
      const railPicked = pickedBranchEntries()
      const railPickedLocals = railPicked.filter((item) => item.kind === 'local')

      /* One descriptor per action, with the availability IDEA would use: delete /
         checkout / compare need another local branch, fetch and push need a remote,
         pull needs an upstream, diff needs pending changes, tag needs a commit.
         The rail renders a user-chosen subset in a user-chosen order. */
      const railActions = RAIL_SPECS.map((spec) => {
        const entry = { id: spec.id, icon: spec.icon, tone: spec.tone, label: t(spec.key), disabled: false, active: false, run: () => {} }
        if (spec.id === 'refresh') { entry.disabled = refreshSpinning === true; entry.spinning = refreshSpinning === true; entry.run = () => { void refresh({ fetchRemote: true, trace: true }) } }
        else if (spec.id === 'newBranch') entry.run = () => setDialog({ kind: 'newBranch' })
        else if (spec.id === 'checkout') {
          // Exactly one picked ref → check THAT out directly (same call the
          // double-click uses); otherwise keep the picker menu.
          if (railPicked.length === 1) { entry.label = t('toolbar.checkoutPicked'); entry.disabled = blocked; entry.run = () => checkout(railPicked[0].entry) }
          else { entry.disabled = otherBranches.length === 0 || blocked; entry.run = (event) => pickBranchMenu(event, 'checkout') }
        }
        else if (spec.id === 'delete') {
          if (railPicked.length > 0) { entry.label = fill(t('toolbar.deletePicked'), { n: railPicked.length }); entry.disabled = blocked; entry.run = () => deleteBranchEntries(railPicked) }
          else { entry.disabled = otherBranches.length === 0; entry.run = (event) => pickBranchMenu(event, 'delete') }
        }
        else if (spec.id === 'compare') { entry.disabled = otherBranches.length === 0; entry.run = (event) => pickBranchMenu(event, 'compare') }
        else if (spec.id === 'diff') { entry.disabled = dirty === 0; entry.run = () => showWorkingDiff() }
        else if (spec.id === 'stash') { entry.disabled = dirty === 0 && stashCount === 0; entry.run = (event) => stashMenu(event) }
        else if (spec.id === 'tag') { entry.disabled = commits.length === 0; entry.run = () => setDialog({ kind: 'newTag' }) }
        else if (spec.id === 'favorite') {
          // One picked LOCAL branch stars/unstars THAT branch; with no selection
          // it keeps starring the current one. Multi-select stays disabled —
          // favorites are per-branch and the toggle model does not batch well.
          const target = railPickedLocals.length === 1 ? railPickedLocals[0].name : headBranch
          entry.disabled = target === ''
          entry.active = favorites.indexOf(target) >= 0
          entry.run = () => toggleFavoriteBranch(target)
        }
        else if (spec.id === 'fetch') {
          if (railPicked.length > 0) { entry.label = fill(t('toolbar.fetchPicked'), { n: railPicked.length }); entry.disabled = blocked; entry.run = () => { void fetchPickedRefs(railPicked) } }
          else { entry.disabled = remoteReady !== true; entry.run = () => { void run('fetch', { prune: true }) } }
        }
        else if (spec.id === 'pull') {
          if (railPickedLocals.length > 0) { entry.label = fill(t('toolbar.pullPicked'), { n: railPickedLocals.length }); entry.disabled = blocked; entry.run = () => { void pullPickedBranches(railPickedLocals) } }
          else { entry.disabled = remoteReady !== true || tracked !== true || blocked; entry.run = () => setDialog({ kind: 'pull' }) }
        }
        else if (spec.id === 'push') {
          if (railPickedLocals.length > 0) { entry.label = fill(t('toolbar.pushPicked'), { n: railPickedLocals.length }); entry.disabled = blocked; entry.run = () => setDialog({ kind: 'pushMany', items: railPickedLocals.map((item) => ({ name: item.name, upstream: item.entry.upstream })) }) }
          else { entry.disabled = remoteReady !== true || blocked; entry.run = () => setDialog({ kind: 'push' }) }
        }
        else if (spec.id === 'changes') {
          entry.available = columns !== true
          entry.active = navTab === 'changes'
          entry.badge = dirty > 0 ? (dirty > 99 ? '99+' : String(dirty)) : null
          entry.run = () => {
            setNavTab('changes')
          }
        }
        else if (spec.id === 'tree') {
          entry.active = columns ? treeOpen : navTab === 'tree'
          if (columns !== true) {
            entry.icon = 'branchBoard'
            entry.label = t('toolbar.branchesWorktrees')
          }
          entry.run = () => {
            if (columns) { foldTree(!treeOpen); return }
            setNavTab('tree')
          }
        }
        else if (spec.id === 'worktrees') {
          entry.available = columns === true
          entry.active = view === 'worktrees'
          entry.run = () => setView(view === 'worktrees' ? 'history' : 'worktrees')
        }
        else if (spec.id === 'float') {
          // Label AND icon follow where the panel actually is: floating panels get
          // the way back, docked ones get the way out.
          entry.available = dockState.float
          entry.active = dockState.floating
          entry.icon = dockState.floating === true ? 'dock' : 'float'
          entry.label = dockState.floating === true ? t('action.dock') : t('action.float')
          entry.run = () => {
            if (dockState.floating === true) { dock.service.dock(floatPaneId); return }
            dock.service.float(dock.tabId)
          }
        }
        else if (spec.id === 'split') {
          entry.available = dockState.split
          entry.run = () => { dock.service.split(dock.paneId) }
        }
        else if (spec.id === 'fullscreen') {
          entry.available = dockState.fullscreen
          entry.active = dock !== null && dock.fullscreen === true
          entry.icon = entry.active === true ? 'collapse' : 'expand'
          entry.label = entry.active === true ? t('action.exitFullscreen') : t('action.fullscreen')
          entry.run = () => {
            const service = dock.service
            const target = typeof service.commandTarget === 'function' ? service.commandTarget(document.activeElement) : undefined
            if (target !== undefined && target !== null) service.toggleFullscreen(target)
          }
        }
        // A running git command greys out the repository actions, never the view.
        // Refresh is an action too: leaving it live stacked another full load on
        // top of the one already running, which is what made the badge blink.
        if (busy === true && RAIL_VIEW_IDS.indexOf(spec.id) < 0) entry.disabled = true
        return entry
      })

      const railOrdered = railConfig.order
        .map((id) => railActions.find((action) => action.id === id))
        // An action this mount cannot perform is not rendered at all — hidden, not
        // disabled: a greyed button for a service the host does not have is noise.
        .filter((action) => action !== undefined && action.available !== false)
      const railVisible = railOrdered.filter((action) => railConfig.hidden.indexOf(action.id) < 0)

      /* The rail is drawn from the row Config when the host serves it: a change
         made in the settings card must show up here without a reload. */
      useEffect(() => subscribeRailConfig(() => {
        setRailConfig(readRailConfig())
        setRailTick((value) => value + 1)
      }), [])
      void railTick

      const applyRail = (next) => { setRailConfig(next); writeRailConfig(next) }
      const moveRailAction = (id, delta) => {
        const order = railConfig.order.slice()
        const at = order.indexOf(id)
        const to = at + delta
        if (at < 0 || to < 0 || to >= order.length) return
        order.splice(at, 1)
        order.splice(to, 0, id)
        applyRail({ order: order, hidden: railConfig.hidden })
      }
      const dropRailAction = (fromId, toId) => {
        if (fromId === null || fromId === toId) return
        const order = railConfig.order.slice()
        const at = order.indexOf(fromId)
        const to = order.indexOf(toId)
        if (at < 0 || to < 0) return
        order.splice(at, 1)
        order.splice(to, 0, fromId)
        applyRail({ order: order, hidden: railConfig.hidden })
      }
      const toggleRailAction = (id) => {
        const hidden = railConfig.hidden.indexOf(id) >= 0
          ? railConfig.hidden.filter((entry) => entry !== id)
          : railConfig.hidden.concat([id])
        applyRail({ order: railConfig.order, hidden: hidden })
      }
      const resetRailActions = () => applyRail({ order: RAIL_IDS.slice(), hidden: [] })

      const RAIL_SLOT = 28
      const railCapacityOf = (vertical) => {
        const span = vertical ? railBox.height : railBox.width
        if (span <= 0) return railVisible.length + 1
        return Math.max(1, Math.floor((span - (vertical ? 14 : 24)) / RAIL_SLOT))
      }

      /* Renders the rail for one orientation: as many buttons as fit, then a more
         menu that lists EVERY action, then the settings button pinned to the end. */
      const renderRail = (vertical) => {
        const capacity = railCapacityOf(vertical)
        // The settings button is never dropped and never pushed out: the more
        // button only appears when there is room for it AND for settings.
        const overflow = railVisible.length + 1 > capacity && capacity >= 3
        const slots = overflow
          ? Math.max(1, capacity - 2)
          : Math.min(railVisible.length, Math.max(0, capacity - 1))
        const children = []
        let lastWasView = null
        for (const action of railVisible.slice(0, slots)) {
          const isView = RAIL_VIEW_IDS.indexOf(action.id) >= 0
          if (lastWasView !== null && isView !== lastWasView) {
            children.push(E('span', {
              key: 'rail-sep-' + action.id,
              className: vertical ? 'board-rail-sep' : 'board-rail-sep-x',
              'aria-hidden': 'true',
            }))
          }
          lastWasView = isView
          children.push(E('button', {
            key: action.id,
            type: 'button',
            className: 'board-rail-btn board-tone-' + action.tone + (action.active === true ? ' board-rail-btn-active' : '') + (action.spinning === true ? ' board-spin' : ''),
            'data-action': action.id,
            'aria-pressed': action.active === true ? 'true' : 'false',
            title: action.disabled === true ? action.label + ' · ' + reason : action.label,
            disabled: action.disabled === true,
            onClick: action.run,
          }, E(Icon, { name: action.icon, size: 18 }),
            action.badge ? E('span', { className: 'board-rail-badge', 'aria-hidden': 'true' }, action.badge) : null))
        }
        if (overflow === true) {
          children.push(E('button', {
            key: 'more',
            type: 'button',
            className: 'board-rail-btn board-rail-more',
            title: t('rail.more'),
            onClick: (event) => openMenuAt(event, railActions.map((action) => ({
              id: 'rail:' + action.id,
              icon: action.icon,
              tone: action.tone,
              label: action.label,
              disabled: action.disabled,
              active: action.active,
              reason: reason,
              run: (inner) => action.run(inner === undefined ? event : inner),
            }))),
          }, E(Icon, { name: 'more', size: 18 })))
        }
        children.push(E('span', { key: 'gap', className: vertical ? 'board-rail-gap' : 'board-rail-gap-x' }))
        children.push(E('button', {
          key: 'settings',
          type: 'button',
          className: 'board-rail-btn board-rail-settings',
          'data-action': 'settings',
          title: t('settings.card.title'),
          onClick: () => setRailSettings(true),
        }, E(Icon, { name: 'settings', size: 18 })))
        return E('div', { className: vertical ? 'board-rail' : 'board-rail-row', ref: railHostRef }, children)
      }

      /* ---------- body per chrome ---------- */

      /* The history↔diff separator only exists while a diff is on screen, and it
         lives inside the middle pane — the diff is the pane below it. Only the
         three-column chrome keeps that split (v0.26.1). */
      const diffGutter = diffPane === null ? null : gutter('diff', 'next')

      /* v0.26.1 — the stacked chromes (stack and compact) show the history list
         and the diff in ONE tabbed window below the changes list: clicking a
         file flips that window to the diff tab instead of splitting the diff out
         and squeezing the history. `withCount` only matters on compact, whose
         changes head (and with it the "changes {n}" badge) is hidden; `withTree`
         adds the tree toggle that chrome has no other way to reach.
         Worktrees are the third tab of that same window. Columns already keeps
         history and diff side by side, so its main pane gets a lighter strip
         that only switches between history and worktrees (`withDiff` false):
         no floating drawer, no separate page, same pane furniture everywhere. */
      const noDiff = patch === '' && patchLoading === false
      const fillDiff = diffPaneOf(true)
      const worktreeActive = view === 'worktrees'
      const diffActive = splitTab === 'diff' && fillDiff !== null
      const historyActive = diffActive === false
      const splitTabs = (withCount, withTree) => E('div', { className: 'board-split-tabs' },
        withCount === true ? E('span', { className: 'board-compact-count' }, fill(t('seg.changes'), { n: dirty })) : null,
        E('button', {
          type: 'button',
          className: 'board-tab',
          'data-active': historyActive ? 'true' : 'false',
          'data-action': 'history-tab',
          onClick: () => setSplitTab('history'),
        }, t('seg.history')),
        E('button', {
          type: 'button',
          className: 'board-tab',
          'data-active': diffActive ? 'true' : 'false',
          'data-action': 'diff-tab',
          disabled: noDiff,
          title: noDiff ? t('diff.empty') : t('diff.codeLabel'),
          onClick: () => setSplitTab('diff'),
        }, t('diff.codeLabel')),
        E('span', { className: 'board-topbar-spacer' }),
        withTree === true ? E('button', {
          type: 'button',
          className: 'board-icon-btn' + (treeOpen ? ' board-icon-btn-active' : ''),
          'data-action': 'tree',
          'aria-pressed': treeOpen ? 'true' : 'false',
          title: t('toolbar.tree'),
          onClick: () => foldTree(!treeOpen),
        }, E(Icon, { name: treeOpen ? 'eye' : 'eyeOff' })) : null)

      /* v0.26.3: a tabbed window keeps its panes mounted and only hides the
         inactive ones. Swapping the elements out unmounted the history list (and
         the commit detail) on every tab switch, which threw away its scroll
         position and the windowed list's state. `display:none` keeps the
         scrollTop (verified in Chromium). The hidden diff measures 0 tall and
         is dropped by measurePanes' `live > 0` filter, so pane geometry stays
         honest. */
      const tabPane = (active, node) => node === null ? null : E('div', { className: 'board-tab-pane' + (active === true ? '' : ' board-tab-pane-hidden') }, node)

      const closeNarrowDiff = () => {
        resetDiff()
        setSelectedPath(null)
        setSplitTab('history')
      }
      const combinedBranchWorktreePane = E('div', { className: 'board-pane board-pane-main', ref: branchSplitRef },
        E('div', { className: 'board-pane', style: { flex: '0 0 ' + Math.round(branchSplitRatio * 1000) / 10 + '%' } },
          E(BranchTree, { t: t, branches: branches, favorites: favorites, onCheckout: checkout, onBrowse: browseBranch, onBranchMenu: branchMenu, onDeleteEntries: deleteBranchEntries, onCopyValues: copyValues, onPicksChange: onBranchPicks, clearSignal: pickEpochs.tree })),
        E('button', {
          type: 'button', className: 'board-gutter board-gutter-h', 'aria-label': t('toolbar.tree') + ' / ' + t('worktrees.title'),
          onPointerDown: (event) => startSimpleSplitDrag(event, branchSplitRef, setBranchSplitRatio, false, 'dsh-git-board:branch-split-ratio'),
          onDoubleClick: () => {
            setBranchSplitRatio(0.70)
            try { localStorage.removeItem('dsh-git-board:branch-split-ratio') } catch (error) { void error }
          },
        }),
        E('div', { className: 'board-pane board-pane-main' }, worktreesPane))
      const conflictView = conflictPath === null ? null : E(ConflictEditor, {
        key: repoRoot + ':' + conflictPath, t: t, base: base, path: conflictPath, request: request, operation: activeOp,
        sessionId: sessionId, commitSettings: commitSettings,
        onSendToChat: (cPath, cOp, cCount) => {
          const prompt = fill(t('cx.chatPrompt'), { operation: cxOpName(t, cOp), path: cPath, n: cCount })
          sendToComposer({ text: prompt, fallback: prompt })
        },
        onResolved: async () => {
          await refresh()
          if (repoRoot !== null) notifyBranchSwitched(sessionId, repoRoot, 'panel')
        },
        onClose: () => setConflictPath(null),
      })
      const narrowLowerPane = conflictView !== null
        ? conflictView
        : diffActive
          ? E('div', { className: 'board-pane board-pane-main' },
              E('div', { className: 'board-nav-backbar' },
                E('button', { type: 'button', className: 'board-btn board-btn-small board-nav-back', onClick: closeNarrowDiff },
                  view === 'detail' ? ('‹ ' + t('action.details')) : '× ' + t('diff.codeLabel')),
                E('span', { className: 'board-nav-title', title: selectedPath || '' }, selectedPath || t('diff.codeLabel'))),
              fillDiff)
          : commitDetailView !== null
            ? commitDetailView
            : historyPane
      const combinedChangesHistoryPane = E('div', { className: 'board-pane board-pane-main', ref: conflictSplitRef },
        E('div', { className: 'board-pane board-pane-main' }, narrowLowerPane),
        conflictView !== null
          ? E('button', {
              type: 'button', className: 'board-gutter board-gutter-h', 'aria-label': t('cx.title') + ' / ' + t('changes.title'),
              onPointerDown: (event) => startSimpleSplitDrag(event, conflictSplitRef, setConflictChangesRatio, true),
              onDoubleClick: () => setConflictChangesRatio(0.28),
            })
          : gutter('changes', 'next'),
        E('div', {
          className: 'board-pane board-pane-changes-stack',
          'data-pane': 'changes',
          style: conflictView !== null ? { height: Math.round(conflictChangesRatio * 1000) / 10 + '%', maxHeight: 'none' } : paneStyle('changes'),
        }, changesPane))
      const narrowStackBody = E('div', { className: 'board-pane board-pane-main' },
        tabPane(navTab === 'changes', combinedChangesHistoryPane),
        tabPane(navTab === 'tree', combinedBranchWorktreePane))

      let body
      if (repoState === null) {
        body = E('div', { className: 'board-body', ref: bodyRef }, E('div', { className: 'board-empty' }, t('status.loading')))
      } else if (nonGitWorkspace === true) {
        body = standaloneBody
      } else if (allMode === true) {
        body = E('div', { className: 'board-body board-body-all', ref: bodyRef }, E(AllRepos, {
          t: t, ctx: props.ctx, sessionId: sessionId, repos: headerRepos, compact: compact,
          commitSettings: commitSettings,
          onStats: setAllStats,
          onMenu: openMenuAt,
          onCopy: copyValues,
          onToast: pushToast,
          onUndoDone: dropUndoToast,
          onPick: (repo) => {
            writeViewMode('repo')
            setViewMode('repo')
            if (repo.path !== repoRoot) pickRepo(repo.path)
          },
          onWrote: (repo) => {
            if (repo.path !== repoRoot) return
            void refresh()
            notifyBranchSwitched(sessionId, repo.path, 'panel')
          },
          onRemoveGit: (repo) => setDialog({ kind: 'removeGit', repo: repo }),
        }))
      } else if (repoRoot === null) {
        body = E('div', { className: 'board-body', ref: bodyRef }, E(RepoPicker, {
          t: t, cwd: cwd === undefined ? '' : cwd, repos: repoOptions, onPick: pickRepo, onOpenRepo: openManualRepo,
        }))
      } else if (compact) {
        body = E('div', { className: 'board-body board-body-compact', ref: bodyRef },
          narrowStackBody)
      } else if (columns) {
        const leftSidebarOpen = treeOpen || worktreeActive
        const leftSidebarContent = treeOpen && worktreeActive
          ? combinedBranchWorktreePane
          : treeOpen
            ? E(BranchTree, { t: t, branches: branches, favorites: favorites, onCheckout: checkout, onBrowse: browseBranch, onBranchMenu: branchMenu, onDeleteEntries: deleteBranchEntries, onCopyValues: copyValues, onPicksChange: onBranchPicks, clearSignal: pickEpochs.tree })
            : worktreesPane
        body = E('div', { className: 'board-body board-body-columns', ref: bodyRef },
          leftSidebarOpen ? E('div', { className: 'board-pane board-pane-tree', 'data-pane': 'tree', style: paneStyle('tree') }, leftSidebarContent) : null,
          leftSidebarOpen ? gutter('tree', 'prev') : null,
          E('div', { className: 'board-pane board-pane-main' },
            conflictView !== null
              ? conflictView
              : E(Fragment, null, commitDetailView !== null ? commitDetailView : historyPane, diffGutter, diffPane)),
          gutter('changes', 'next'),
          E('div', { className: 'board-pane board-pane-changes', 'data-pane': 'changes', style: paneStyle('changes') }, changesPane))
      } else {
        body = E('div', { className: 'board-body board-body-stack', ref: bodyRef },
          narrowStackBody)
      }

      /* ---------- overlays ---------- */

      const overlays = []
      if (menu !== null) {
        overlays.push(E(ContextMenu, {
          key: 'menu',
          anchor: { x: menu.x, y: menu.y },
          boundsWidth: menu.boundsWidth,
          boundsHeight: menu.boundsHeight,
          items: menu.items,
          onClose: () => setMenu(null),
        }))
      }
      if (picker !== null) {
        /* The panel header's repo/branch switchers share the ContextMenu
           surface (same clamping and outside-click), but their body is the
           searchable picker instead of an item list. */
        const branchList = branches === null ? [] : branches.local
        overlays.push(E(ContextMenu, {
          key: 'picker',
          anchor: { x: picker.x, y: picker.y },
          boundsWidth: picker.boundsWidth,
          boundsHeight: picker.boundsHeight,
          items: [],
          body: E(SearchPicker, {
            key: picker.kind,
            mode: picker.kind,
            t: t,
            repos: picker.kind === 'repo' ? headerRepos : [],
            branches: picker.kind === 'branch' ? branchList : [],
            current: picker.kind === 'repo' ? repoRoot : (branches === null ? '' : branches.branch),
            onOpenRepo: picker.kind === 'repo' ? openManualRepo : undefined,
            onPick: (value, row) => {
              setPicker(null)
              if (picker.kind === 'repo') {
                if (value !== repoRoot) pickRepo(value)
                return
              }
              if (row.head !== true) void checkout(row)
            },
            onClose: () => setPicker(null),
          }),
          onClose: () => setPicker(null),
        }))
      }
      if (railSettings === true) {
        overlays.push(E(RailSettings, {
          key: 'rail-settings',
          t: t,
          items: railOrdered.map((action) => ({
            id: action.id,
            icon: action.icon,
            tone: action.tone,
            label: action.label,
            hidden: railConfig.hidden.indexOf(action.id) >= 0,
          })),
          onMove: moveRailAction,
          onDrop: dropRailAction,
          onToggle: toggleRailAction,
          onReset: resetRailActions,
          onClose: () => setRailSettings(false),
        }))
      }
      if (dialog !== null && (dialog.kind === 'newBranch' || dialog.kind === 'createTracking' || dialog.kind === 'renameBranch' || dialog.kind === 'newTag' || dialog.kind === 'deleteTag' || dialog.kind === 'commitMsg')) {
        const titles = { newBranch: t('prompt.newBranch'), createTracking: t('prompt.createTracking'), renameBranch: t('prompt.renameBranch'), newTag: t('prompt.newTag'), deleteTag: t('prompt.deleteTag'), commitMsg: t('prompt.commitMessage') }
        overlays.push(E(PromptDialog, {
          key: 'prompt',
          title: titles[dialog.kind],
          placeholder: dialog.from === undefined ? t('prompt.fromHead') : dialog.from,
          initialValue: dialog.kind === 'renameBranch' ? dialog.from : (dialog.kind === 'createTracking' ? dialog.name : ''),
          okLabel: t('confirm.ok'), cancelLabel: t('confirm.cancel'),
          onCancel: () => setDialog(null),
          onSubmit: (value) => { void submitDialog(dialog, value) },
        }))
      }
      if (dialog !== null && dialog.kind === 'clone') {
        overlays.push(E(CloneDialog, {
          key: 'clone',
          title: t('clone.title'),
          urlPlaceholder: t('clone.url'),
          dirPlaceholder: t('clone.dir'),
          okLabel: t('clone.run'), cancelLabel: t('confirm.cancel'),
          onCancel: () => setDialog(null),
          onSubmit: (url, dir) => { setDialog(null); void run('clone', { url: url, dir: dir }) },
        }))
      }
      if (dialog !== null && dialog.kind === 'merge') {
        overlays.push(E(MergeDialog, {
          key: 'merge', t: t, branch: dialog.branch, current: headBranch,
          onCancel: () => setDialog(null),
          onSubmit: (mode) => { setDialog(null); mergeWithMode(dialog.branch, mode) },
        }))
      }
      if (dialog !== null && dialog.kind === 'pull') {
        const pullTarget = summary === null || summary.upstream === null || summary.upstream === undefined
          ? (remoteNames[0] === undefined ? 'origin' : remoteNames[0])
          : summary.upstream
        overlays.push(E(PullDialog, {
          key: 'pull', t: t, target: pullTarget,
          onCancel: () => setDialog(null),
          onSubmit: (mode) => { setDialog(null); void run('pull', { mode: mode }) },
        }))
      }
      if (dialog !== null && dialog.kind === 'conflictAbort') {
        const operationName = cxOpName(t, dialog.operation)
        overlays.push(E(ConfirmDialog, {
          key: 'conflictAbort', t: t,
          title: t('cx.abortTitle'), text: t('cx.abortText'),
          okLabel: t('cx.abort'), cancelLabel: t('confirm.cancel'),
          onCancel: () => setDialog(null),
          onConfirm: () => {
            setDialog(null)
            void (async () => {
              const data = await run('conflictAbort', {})
              if (data !== undefined) pushToast({ text: fill(t('cx.abortDone'), { operation: operationName }), icon: 'check', tone: 'ok', ttl: 6000 })
            })()
          },
        }))
      }
      if (dialog !== null && dialog.kind === 'worktreeAdd') {
        overlays.push(E(WorktreeDialog, {
          key: 'worktreeAdd', t: t,
          title: t('worktrees.new'),
          cancelLabel: t('confirm.cancel'),
          onSubmit: (draft) => createWorktree(draft),
        }))
      }
      if (dialog !== null && dialog.kind === 'worktreeRemove') {
        const force = dialog.force === true
        overlays.push(E(ConfirmDialog, {
          key: 'worktreeRemove', t: t,
          title: t('worktrees.remove'),
          text: fill(force === true ? t('worktrees.removeDirty') : t('worktrees.removeConfirm'), { path: dialog.tree.path }),
          okLabel: t('worktrees.remove'), cancelLabel: t('confirm.cancel'),
          onCancel: () => setDialog(null),
          onConfirm: () => { const tree = dialog.tree; const forced = force; void removeWorktree(tree, forced) },
        }))
      }
      if (dialog !== null && dialog.kind === 'worktreePrune') {
        overlays.push(E(ConfirmDialog, {
          key: 'worktreePrune', t: t,
          title: t('worktrees.prune'),
          text: t('worktrees.pruneConfirm'),
          okLabel: t('worktrees.prune'), cancelLabel: t('confirm.cancel'),
          onCancel: () => setDialog(null),
          onConfirm: () => { void pruneWorktrees() },
        }))
      }
      /* SCM ▸ additions (v0.15): each destructive one is a ConfirmDialog whose
         text names the exact target; the tag/remote ones carry the picked
         remote through. */
      if (dialog !== null && dialog.kind === 'undoCommit') {
        overlays.push(E(ConfirmDialog, {
          key: 'undoCommit', t: t,
          title: t('confirm.title'),
          text: t('confirm.undoCommit'),
          okLabel: t('confirm.ok'), cancelLabel: t('confirm.cancel'),
          onCancel: () => setDialog(null),
          onConfirm: () => { setDialog(null); void undoLastCommit() },
        }))
      }
      if (dialog !== null && dialog.kind === 'discardAll') {
        overlays.push(E(ConfirmDialog, {
          key: 'discardAll', t: t,
          title: t('confirm.title'),
          text: fill(t('confirm.discardMany'), { n: discardablePaths.length })
            + (discardableUntracked > 0 ? ' ' + fill(t('confirm.discardManyUntracked'), { m: discardableUntracked }) : ''),
          okLabel: t('confirm.ok'), cancelLabel: t('confirm.cancel'),
          onCancel: () => setDialog(null),
          onConfirm: () => { setDialog(null); void discardAllChanges() },
        }))
      }
      if (dialog !== null && dialog.kind === 'pushForce') {
        overlays.push(E(ConfirmDialog, {
          key: 'pushForce', t: t,
          title: t('confirm.title'),
          text: t('confirm.pushForce'),
          okLabel: t('confirm.ok'), cancelLabel: t('confirm.cancel'),
          onCancel: () => setDialog(null),
          onConfirm: () => { setDialog(null); void run('push', { force: true, confirm: true }) },
        }))
      }
      if (dialog !== null && dialog.kind === 'deleteRemoteBranch') {
        overlays.push(E(ConfirmDialog, {
          key: 'deleteRemoteBranch', t: t,
          title: t('confirm.title'),
          text: fill(t('confirm.deleteRemoteBranch'), { remote: dialog.remote, branch: dialog.branch }),
          okLabel: t('confirm.ok'), cancelLabel: t('confirm.cancel'),
          onCancel: () => setDialog(null),
          onConfirm: () => { const r = dialog.remote; const b = dialog.branch; setDialog(null); void run('branchDeleteRemote', { remote: r, branch: b, confirm: true }) },
        }))
      }
      if (dialog !== null && dialog.kind === 'remoteAdd') {
        overlays.push(E(CloneDialog, {
          key: 'remoteAdd',
          title: t('more.addRemote'),
          urlPlaceholder: t('prompt.remoteName'),
          dirPlaceholder: t('prompt.remoteUrl'),
          okLabel: t('confirm.ok'), cancelLabel: t('confirm.cancel'),
          onCancel: () => setDialog(null),
          onSubmit: (name, url) => { setDialog(null); void run('remoteAdd', { name: name, url: url }) },
        }))
      }
      if (dialog !== null && dialog.kind === 'remoteRemove') {
        overlays.push(E(ConfirmDialog, {
          key: 'remoteRemove', t: t,
          title: t('confirm.title'),
          text: fill(t('confirm.remoteRemove'), { name: dialog.name }),
          okLabel: t('confirm.ok'), cancelLabel: t('confirm.cancel'),
          onCancel: () => setDialog(null),
          onConfirm: () => { const n = dialog.name; setDialog(null); void run('remoteRemove', { name: n, confirm: true }) },
        }))
      }
      if (dialog !== null && dialog.kind === 'stashClear') {
        overlays.push(E(ConfirmDialog, {
          key: 'stashClear', t: t,
          title: t('confirm.title'),
          text: t('confirm.stashClear'),
          okLabel: t('confirm.ok'), cancelLabel: t('confirm.cancel'),
          onCancel: () => setDialog(null),
          onConfirm: () => { setDialog(null); void run('stashClear', { confirm: true }) },
        }))
      }
      if (dialog !== null && dialog.kind === 'deleteRemoteTag') {
        const tagOptions = branches !== null && Array.isArray(branches.tags) ? branches.tags.map((item) => item.name) : []
        overlays.push(E(PromptDialog, {
          key: 'deleteRemoteTag',
          title: t('more.tagDeleteRemote'),
          placeholder: fill(t('prompt.deleteRemoteTag'), { remote: remoteNames[0] === undefined ? 'origin' : remoteNames[0] }),
          initialValue: typeof dialog.initialValue === 'string' ? dialog.initialValue : (tagOptions.length === 1 ? tagOptions[0] : ''),
          options: tagOptions,
          okLabel: t('confirm.ok'), cancelLabel: t('confirm.cancel'),
          onCancel: () => setDialog(null),
          onSubmit: (name) => { setDialog(null); void run('tagDeleteRemote', { remote: remoteNames[0] === undefined ? 'origin' : remoteNames[0], name: name, confirm: true }) },
        }))
      }
      if (dialog !== null && dialog.kind === 'pushTags') {
        overlays.push(E(ConfirmDialog, {
          key: 'pushTags', t: t,
          title: t('confirm.title'),
          text: fill(t('confirm.pushTags'), { remote: remoteNames[0] === undefined ? 'origin' : remoteNames[0] }),
          okLabel: t('confirm.ok'), cancelLabel: t('confirm.cancel'),
          onCancel: () => setDialog(null),
          onConfirm: () => { setDialog(null); void run('pushTags', { remote: remoteNames[0] === undefined ? 'origin' : remoteNames[0], confirm: true }) },
        }))
      }
      if (dialog !== null && dialog.kind === 'deleteBranch') {
        const guarded = isProtectedBranch(dialog.name)
        overlays.push(E(ConfirmDialog, {
          key: 'delete',
          t: t,
          title: t('confirm.title'),
          text: fill(guarded ? t('confirm.protected') : t('delete.confirm'), { name: dialog.name }),
          requireText: guarded ? dialog.name : undefined,
          okLabel: t('confirm.ok'), cancelLabel: t('confirm.cancel'),
          onCancel: () => setDialog(null),
          onConfirm: () => { const name = dialog.name; setDialog(null); void deleteBranch(name) },
        }))
      }
      /* The plain delete was refused because the branch still carries commits
         that are not fully merged. Offer the deliberate force path instead of
         leaving the user at an error banner; the undo toast is still attached
         to the forced delete. */
      if (dialog !== null && dialog.kind === 'deleteBranchForce') {
        const names = dialog.names
        const listed = names.length <= 5 ? names.join('、') : names.slice(0, 5).join('、') + ' …'
        overlays.push(E(ConfirmDialog, {
          key: 'deleteBranchForce',
          t: t,
          title: t('confirm.title'),
          text: fill(t('delete.unmerged'), { name: listed }),
          okLabel: t('confirm.ok'), cancelLabel: t('confirm.cancel'),
          onCancel: () => setDialog(null),
          onConfirm: () => { setDialog(null); void deleteBranchNames(names, true) },
        }))
      }
      if (dialog !== null && dialog.kind === 'stashDrop') {
        overlays.push(E(ConfirmDialog, {
          key: 'stashDrop',
          t: t,
          title: t('confirm.title'),
          text: fill(t('stashDrop.confirm'), { ref: dialog.ref }),
          okLabel: t('confirm.ok'), cancelLabel: t('confirm.cancel'),
          onCancel: () => setDialog(null),
          onConfirm: () => { const ref = dialog.ref; setDialog(null); void dropStash(ref) },
        }))
      }
      /* Multi-select delete (issue #13): local branches / remote branches / tags
         in ONE confirm — each rides its existing destructive host method, and a
         protected local branch keeps the type-the-name gate. */
      if (dialog !== null && dialog.kind === 'deleteRefs') {
        const guardedName = dialog.locals.find((name) => isProtectedBranch(name) === true)
        const listed = dialog.locals
          .concat(dialog.tags)
          .concat(dialog.remotes.map((item) => item.remote + '/' + item.branch))
        const listText = listed.length <= 8 ? listed.join('、') : listed.slice(0, 8).join('、') + ' …'
        overlays.push(E(ConfirmDialog, {
          key: 'deleteRefs',
          t: t,
          title: t('confirm.title'),
          text: fill(t('confirm.deleteRefs'), { b: dialog.locals.length, r: dialog.remotes.length, g: dialog.tags.length })
            + (listText === '' ? '' : ' ' + listText),
          requireText: guardedName === undefined ? undefined : guardedName,
          okLabel: t('confirm.ok'), cancelLabel: t('confirm.cancel'),
          onCancel: () => setDialog(null),
          onConfirm: () => {
            const locals = dialog.locals
            const tags = dialog.tags
            const remotes = dialog.remotes
            setDialog(null)
            if (locals.length > 0) void deleteBranches(locals)
            if (tags.length > 0) void run('tagDelete', { names: tags })
            const byRemote = new Map()
            for (const item of remotes) {
              if (byRemote.has(item.remote) === false) byRemote.set(item.remote, [])
              byRemote.get(item.remote).push(item.branch)
            }
            for (const pair of byRemote) void run('branchDeleteRemote', { remote: pair[0], branches: pair[1], confirm: true })
          },
        }))
      }
      /* Multi-select discard: tracked paths (including conflicted) return to
         HEAD, untracked through `clean -fd` — the same two-lane split as
         Discard All. */
      if (dialog !== null && dialog.kind === 'discardMany') {
        overlays.push(E(ConfirmDialog, {
          key: 'discardMany',
          t: t,
          title: t('confirm.title'),
          text: fill(t('confirm.discardMany'), { n: dialog.tracked.length + dialog.untracked.length })
            + (dialog.untracked.length > 0 ? ' ' + fill(t('confirm.discardManyUntracked'), { m: dialog.untracked.length }) : ''),
          okLabel: t('confirm.ok'), cancelLabel: t('confirm.cancel'),
          onCancel: () => setDialog(null),
          onConfirm: () => {
            const tracked = dialog.tracked
            const untracked = dialog.untracked
            setDialog(null)
            if (tracked.length > 0) void run('discard', { paths: tracked, confirm: true })
            if (untracked.length > 0) void run('discard', { paths: untracked, untracked: true, confirm: true })
          },
        }))
      }
      if (dialog !== null && dialog.kind === 'discard') {
        overlays.push(E(ConfirmDialog, {
          key: 'discard',
          t: t,
          title: t('confirm.title'),
          text: dialog.group === 'untracked'
            ? fill(t('discard.untracked.confirm'), { path: dialog.item.path })
            : fill(t('discard.confirm'), { path: dialog.item.path }),
          okLabel: t('confirm.ok'), cancelLabel: t('confirm.cancel'),
          onCancel: () => setDialog(null),
          onConfirm: () => {
            const item = dialog.item
            const group = dialog.group
            setDialog(null)
            void discardChanges(item, group)
          },
        }))
      }
      if (dialog !== null && dialog.kind === 'reset') {
        overlays.push(E(ConfirmDialog, {
          key: 'reset', t: t,
          title: t('confirm.title'),
          text: dialog.mode === 'hard' ? fill(t('resetHard.confirm'), { hash: dialog.hash.slice(0, 8) }) : fill(t('resetSoft.confirm'), { hash: dialog.hash.slice(0, 8) }),
          okLabel: t('confirm.ok'), cancelLabel: t('confirm.cancel'),
          onCancel: () => setDialog(null),
          onConfirm: () => { setDialog(null); void run('reset', { hash: dialog.hash, mode: dialog.mode, confirm: true }) },
        }))
      }
      if (dialog !== null && dialog.kind === 'checkoutCommit') {
        overlays.push(E(ConfirmDialog, {
          key: 'checkoutCommit', t: t,
          title: t('confirm.title'), text: fill(t('checkoutCommit.confirm'), { hash: dialog.hash.slice(0, 8) }),
          okLabel: t('confirm.ok'), cancelLabel: t('confirm.cancel'),
          onCancel: () => setDialog(null),
          onConfirm: () => { setDialog(null); void run('checkout', { branch: dialog.hash }) },
        }))
      }
      if (dialog !== null && dialog.kind === 'push') {
        const branch = summary === null ? '' : summary.branch
        const target = summary === null || summary.upstream === null ? 'origin' : summary.upstream
        overlays.push(E(ConfirmDialog, {
          key: 'push', t: t,
          title: t('confirm.title'), text: fill(t('push.confirm'), { branch: branch, upstream: target }),
          okLabel: t('confirm.ok'), cancelLabel: t('confirm.cancel'),
          onCancel: () => setDialog(null),
          onConfirm: () => {
            setDialog(null)
            void run('push', { confirm: true, setUpstream: summary !== null && summary.upstream === null })
          },
        }))
      }
      // Batch push of the picked local branches — one confirmation naming every
      // branch, then a plain `git push origin name` per branch (each sets its
      // own upstream when it does not track one yet).
      if (dialog !== null && dialog.kind === 'removeGit' && dialog.repo !== undefined && dialog.repo !== null) {
        const target = dialog.repo
        overlays.push(E(ConfirmDialog, {
          key: 'dialog',
          t: t,
          title: t('all.removeGitTitle'),
          body: fill(t('all.removeGitBody'), { name: target.name || target.path }),
          detail: target.path,
          confirmLabel: t('all.removeGitConfirm'),
          danger: true,
          onCancel: () => setDialog(null),
          onConfirm: () => {
            setDialog(null)
            void removeGitRepo(target)
          },
        }))
      }
      if (dialog !== null && dialog.kind === 'pushMany') {
        overlays.push(E(ConfirmDialog, {
          key: 'pushMany', t: t,
          title: t('confirm.title'), text: fill(t('push.confirmMany'), { n: dialog.items.length, names: dialog.items.map((item) => item.name).join(', ') }),
          okLabel: t('confirm.ok'), cancelLabel: t('confirm.cancel'),
          onCancel: () => setDialog(null),
          onConfirm: () => {
            setDialog(null)
            void (async () => {
              for (const item of dialog.items) {
                await run('push', { branch: item.name, confirm: true, setUpstream: item.upstream === null || item.upstream === undefined })
              }
            })()
          },
        }))
      }

      // Wide chromes (the bottom workbench) get the vertical IDE rail on the left;
      // narrow ones (the native right sidebar) get the same actions as one
      // horizontal row under the repo/branch bar, and every action lives in
      // exactly one place.
      // While a divider is being dragged the whole panel stops selecting text and
      // keeps the resize cursor, even though the pointer has left the 8px gutter.
      return E('div', {
        className: 'board-root'
          + (compact ? ' board-root-narrow' : '')
          + (nonGitWorkspace === true ? ' board-root-standalone' : '')
          + (paneDragging === null ? '' : ' board-pane-dragging' + (paneByWidth ? '-v' : '-h')),
        ref: hostRef,
      }, nonGitWorkspace === true ? standaloneHeader : topBar,
        /* The rail acts on the bound repository, so the overview hides both
           orientations of it (issue #37); every card carries its own verbs. */
        columns === true || repoRoot === null || allMode === true ? null : renderRail(false),
        banner, noteBanner, nonGitWorkspace === true ? null : opbar,
        nonGitWorkspace === true ? null : E(LoadTrace, { t: t, trace: traceRef.current, tick: traceTick, request: request, cwd: cwd, repoRoot: repoRoot }),
        E('div', { className: 'board-shell' },
          columns === true && repoRoot !== null && allMode !== true ? renderRail(true) : null,
          body),
        nonGitWorkspace === true ? null : detailOverlay,
        nonGitWorkspace === true || gitOutput === null ? null : E(GitOutputDrawer, {
          t: t, entries: gitOutput,
          onRefresh: () => { void openGitOutput() },
          onClose: () => setGitOutput(null),
        }),
        nonGitWorkspace === true ? null : overlays,
        E(ToastStack, { t: t, toasts: toasts }))
    }

    function copyText(text) {
      try {
        void navigator.clipboard.writeText(text)
      } catch (error) { void error }
    }

    /* ============================== styles ============================== */
    /* Tokens only (--dsw-alias-*): transparent themes and background plugins
       (dsh-any-background) keep showing through, like the host's own panels. */

    /* Lane-hover trace, generated: one rule per lane (lanes are capped at
       GRAPH_MAX_LANES, so this is a fixed handful). When the scroll container
       carries data-hover-lane="N", every graph stroke whose data-lane differs
       fades — the hovered lane reads as one continuous thread down the graph
       with zero React involvement. */
    const LANE_TRACE_RULES = []
    for (let lane = 0; lane < GRAPH_MAX_LANES; lane += 1) {
      LANE_TRACE_RULES.push(
        '.board-history-scroll[data-hover-lane="' + lane + '"] .board-graph line:not([data-lane="' + lane + '"])'
        + ',.board-history-scroll[data-hover-lane="' + lane + '"] .board-graph path:not([data-lane="' + lane + '"])'
        + ',.board-history-scroll[data-hover-lane="' + lane + '"] .board-graph circle:not([data-lane="' + lane + '"])'
        + '{stroke-opacity:.18;fill-opacity:.18}',
      )
    }
    LANE_TRACE_RULES.push('.board-graph line,.board-graph path,.board-graph circle{transition:stroke-opacity .15s,fill-opacity .15s}')
    /* The rail refresh button spins while its fetch+refresh round-trip runs. */
    LANE_TRACE_RULES.push('.board-spin svg{animation:board-spin-rotate .9s linear infinite}')
    LANE_TRACE_RULES.push('@keyframes board-spin-rotate{to{transform:rotate(360deg)}}')

    const CSS = [
      '.board-root{position:relative;display:flex;flex-direction:column;height:100%;min-height:0;background:transparent;color:var(--dsw-alias-label-primary);font-family:var(--board-font-ui);font-size:13px;line-height:1.45;font-weight:400;overflow:hidden;--dsw-radius-xs:4px;--dsw-radius-sm:6px;--dsw-radius-md:6px;--dsw-radius-lg:8px;--dsw-radius-panel:12px;--board-font-ui:var(--dsw-font-family,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei","Helvetica Neue",Helvetica,Arial,sans-serif)}',
      '.board-topbar{display:flex;align-items:center;gap:8px;padding:7px 10px;flex:none;min-width:0;border-bottom:1px solid var(--dsw-alias-border-l2);overflow:hidden;min-height:40px;box-sizing:border-box;background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 55%,transparent)}',
      '.board-topbar-spacer{flex:1;min-width:4px}',
      '.board-busy{color:var(--dsw-alias-label-tertiary);flex:none;white-space:nowrap;font-size:12px;font-weight:500}',
      '.board-track{color:var(--dsw-alias-label-secondary);flex:none;font-variant-numeric:tabular-nums;white-space:nowrap}',
      '.board-select-wrap{display:inline-flex;align-items:center;gap:4px;min-width:0;flex:0 1 auto;max-width:90%;color:var(--dsw-alias-label-secondary)}',
      '.board-select{appearance:none;-webkit-appearance:none;background:transparent;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm,6px);color:var(--dsw-alias-label-primary);font:inherit;font-weight:500;padding:1px 6px;height:22px;max-width:min(280px,42%);min-width:0;cursor:pointer;text-overflow:ellipsis}',
      '.board-select:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.board-select:focus-visible{outline:1px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-1px}',
      '.board-select-btn{display:inline-flex;align-items:center;gap:4px;text-align:left;white-space:nowrap;overflow:hidden}',
      '.board-select-btn .board-repo-name{flex:1;min-width:0;max-width:none}',
      '.board-select-repo{max-width:none}',
      '.board-select option,.board-filter-select option{background:var(--dsw-alias-bg-layer-1,#22262e);color:var(--dsw-alias-label-primary,#e6e8ee)}',
      /* Long branch names (the topbar picker) stay on ONE line: the top bar is
         a single command row, so a long branch truncates with an ellipsis. The
         complete name remains in the wrapper/button title tooltip and in the
         dropdown picker. */
      '.board-select-branch{max-width:none;height:22px;min-height:22px;align-items:center;white-space:nowrap;overflow:hidden}',
      '.board-select-branch .board-repo-name{display:block;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;line-height:1.3}',
      '.board-repo-static{display:inline-flex;align-items:center;gap:5px;min-width:0;color:var(--dsw-alias-label-secondary)}',
      '.board-repo-name{color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:none}',
      '.board-icon-btn{display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;border:none;border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;padding:0;flex:none}',
      // The native right-sidebar chip renders the title's children directly in
      // dockkit's flex row; pin the leading glyph so a long label cannot
      // shrink it (the row's own 5px gap supplies the spacing).
      '.board-tab-title-icon{display:inline-flex;align-items:center;flex:none}',
      '.board-icon-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.board-icon-btn:disabled{opacity:.4;cursor:default}',
      '.board-icon-btn-active{background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover));color:var(--dsw-alias-label-primary)}',
      '.board-banner{display:flex;align-items:center;gap:8px;padding:4px 8px;flex:none;color:var(--dsw-alias-state-error-primary)}',
      '.board-note{display:flex;align-items:center;gap:8px;padding:4px 8px;flex:none;color:var(--dsw-alias-label-secondary)}',
      /* ---- cross-repository overview (issue #37) ---- */
      '.board-icon-btn.board-viewmode{gap:4px;width:auto;padding:0 6px;flex:none;color:var(--dsw-alias-label-secondary)}',
      '.board-viewmode:hover{color:var(--dsw-alias-label-primary)}',
      '.board-viewmode-on{background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover));color:var(--dsw-alias-label-primary)}',
      '.board-viewmode-label{font-size:12px;white-space:nowrap}',
      '.board-root-narrow .board-viewmode-label{display:none}',
      '.board-topbar-all{gap:10px;background:transparent}',
      '.board-all-count{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;font-size:12.5px;font-weight:500}',
      '.board-body-all{padding:14px 16px 22px;overflow:auto;scrollbar-width:thin}',
      '.board-all{display:flex;flex-direction:column;gap:12px;min-height:0;flex:1;width:100%;max-width:1480px;margin:0 auto}',
      '.board-all-head{display:flex;align-items:center;gap:8px;flex:none;min-height:28px}',
      '.board-all-note{color:var(--dsw-alias-label-tertiary);font-size:12px;white-space:nowrap;font-weight:400}',
      '.board-all-list{display:flex;flex-direction:column;gap:12px;min-height:0}',
      '.board-all-grid{display:flex;flex-wrap:wrap;justify-content:flex-start;align-items:flex-start;gap:14px}',
      '.board-all-card{position:relative;display:flex;flex-direction:column;min-width:0;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md,6px);background:var(--dsw-alias-bg-layer-1,#22262e);overflow:hidden;transition:border-color .15s ease}',
      '.board-all-card-head{display:flex;align-items:center;gap:8px;padding:10px 12px;flex:none;min-width:0;border-bottom:1px solid var(--dsw-alias-border-l2);background:color-mix(in srgb,var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-layer-1)) 55%,transparent)}',
      '.board-all-card-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600;color:var(--dsw-alias-label-primary);font-size:13.5px;letter-spacing:.01em}',
      '.board-all-card-branch{display:inline-flex;align-items:center;gap:4px;flex:none;max-width:42%;overflow:hidden;white-space:nowrap;font-size:11.5px;color:var(--dsw-alias-brand-primary);padding:1px 8px;border-radius:999px;corner-shape:round;background:color-mix(in srgb,var(--dsw-alias-brand-primary) 9%,transparent);font-weight:500;line-height:18px}',
      '.board-all-card-branch > span{overflow:hidden;text-overflow:ellipsis}',
      '.board-all-card-loading{padding:8px 12px;flex:none;font-size:12px;color:var(--dsw-alias-label-tertiary);font-weight:400}',
      '.board-all-card-body{display:flex;flex-direction:column;min-height:0;max-height:420px}',
      '.board-all-card-error{display:flex;align-items:center;gap:8px;padding:6px 12px;flex:none;font-size:12px;color:var(--dsw-alias-state-error-primary)}',
      '.board-all-error-text{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.board-all-diff{display:flex;flex-direction:column;min-height:0;max-height:340px;border-bottom:1px solid var(--dsw-alias-border-l2);background:color-mix(in srgb,var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-layer-1)) 45%,transparent)}',
      '.board-all-diff-head{display:flex;align-items:center;gap:6px;padding:6px 12px;flex:none;border-bottom:1px solid var(--dsw-alias-border-l2)}',
      '.board-all-diff-path{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;color:var(--dsw-alias-label-secondary)}',
      '.board-all-diff .board-lf-body{max-height:300px}',
      '.board-all-clean{display:flex;align-items:center;gap:8px;padding:12px;min-width:0;color:var(--dsw-alias-label-secondary);min-height:64px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md,6px);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 55%,transparent);font-size:12.5px;transition:border-color .15s ease,background .15s ease}',
      '.board-all-clean-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-primary);min-width:0;font-weight:500}',
      '.board-all-clean-branch{max-width:24%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;color:var(--dsw-alias-label-secondary);flex:none;padding:1px 7px;border-radius:999px;corner-shape:round;background:var(--dsw-alias-interactive-bg-hover);line-height:16px}',
      '.board-all-clean-note{font-size:11.5px;white-space:nowrap;color:var(--dsw-alias-label-tertiary);flex:none;font-weight:400}',

      '.board-banner-text{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis}',
      '.board-shell{flex:1;min-height:0;display:flex;overflow:hidden}',
      '.board-rail{width:38px;flex:none;display:flex;flex-direction:column;align-items:center;gap:2px;padding:6px 0;overflow:visible;border-right:1px solid var(--dsw-alias-border-l2);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 35%,transparent)}',
      '.board-rail-gap{flex:1;min-height:2px}',
      '.board-rail-gap-x{flex:1;min-width:2px}',
      '.board-rail-row{display:flex;align-items:center;gap:4px;padding:4px 8px;flex:none;min-width:0;overflow:visible;border-bottom:1px solid var(--dsw-alias-border-l2);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 35%,transparent)}',
      '.board-rail-btn{position:relative;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;border:none;border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;padding:0;flex:none}',
      '.board-rail-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.board-rail-btn:disabled{opacity:.28;cursor:default}',
      '.board-rail-btn-active{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-brand-primary);box-shadow:inset 0 -2px 0 color-mix(in srgb,var(--dsw-alias-brand-primary) 65%,transparent)}',
      '.board-rail-sep{flex:none;width:18px;height:1px;margin:2px 0;background:var(--dsw-alias-border-l2)}',
      '.board-rail-sep-x{flex:none;width:1px;height:18px;margin:0 2px;background:var(--dsw-alias-border-l2)}',
      '.board-rail-more,.board-rail-settings{color:var(--dsw-alias-label-tertiary)}',
      '.board-rail-more:hover,.board-rail-settings:hover{color:var(--dsw-alias-label-primary)}',
      '.board-tone-primary{color:var(--dsw-alias-label-primary)}',
      '.board-tone-secondary{color:var(--dsw-alias-label-secondary)}',
      '.board-tone-accent{color:var(--dsw-alias-brand-primary)}',
      '.board-tone-success{color:var(--dsw-alias-state-success-primary)}',
      '.board-tone-warn{color:var(--dsw-alias-state-warn-primary,var(--dsw-alias-brand-primary))}',
      '.board-tone-danger{color:var(--dsw-alias-state-error-primary)}',
      '.board-tone-violet{color:var(--dsw-alias-state-business-primary,#b083f0)}',
      '.board-tone-cyan{color:var(--dsw-alias-link,#59b0d6)}',
      '.board-icon-btn-small{width:20px;height:20px;border-radius:var(--dsw-radius-xs,4px)}',
      // A panel dragged narrower than COMPACT_MAX_WIDTH (the compact chrome) is the
      // case where 'nowrap + ellipsis' stops being readable: the overlays clamp
      // their own width, and their text wraps inside that box instead of clipping.
      // The settings card (the host's plugin page renders it inside its own
      // section): one row per rail action, themed entirely by tokens.
      // The card shell below is the visual twin of the pc-card / dl-card /
      // gb-card pattern the sibling plugins draw.
      '.board-card{list-style:none;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md,6px);background:var(--dsw-alias-bg-layer-3);transition:border-color .16s,background .16s;--dsw-radius-xs:4px;--dsw-radius-sm:6px;--dsw-radius-md:6px;--dsw-radius-lg:8px;--dsw-radius-panel:12px;--board-font-ui:var(--dsw-font-family,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei","Helvetica Neue",Helvetica,Arial,sans-serif);font-family:var(--board-font-ui)}',
      '.board-card:hover{border-color:var(--dsw-alias-label-dimmed)}',
      '.board-card-header{width:100%;border:0;background:none;font:inherit;color:inherit;text-align:left;display:flex;align-items:center;gap:12px;padding:14px 16px;border-radius:var(--dsw-radius-md,6px)}',
      '.board-card-head-text{flex:1;min-width:0;display:flex;flex-direction:column;gap:4px}',
      '.board-card-name{font-size:15px;font-weight:600;line-height:1.4;color:var(--dsw-alias-label-primary)}',
      '.board-card-desc{font-size:13px;line-height:1.5;color:var(--dsw-alias-label-tertiary)}',
      '.board-card-body{padding:8px 16px 16px}',
      '.board-card-page{max-width:640px}',
      '.board-settings{display:flex;flex-direction:column;gap:8px;min-width:0}',
      '.board-settings-head{display:flex;flex-direction:column;gap:2px}',
      '.board-settings-title{font-weight:600;color:var(--dsw-alias-label-primary)}',
      '.board-settings-hint{color:var(--dsw-alias-label-tertiary);font-weight:400}',
      '.board-settings-note{color:var(--dsw-alias-state-warn-primary,var(--dsw-alias-brand-primary));font-weight:400}',
      '.board-settings-note-hidden{display:none}',
      '.board-settings-error{color:var(--dsw-alias-state-error-primary);font-weight:400}',
      '.board-settings-subnote{color:var(--dsw-alias-label-tertiary);font-weight:400;font-size:12px}',
      '.board-settings-sub{margin-top:6px;font-weight:600;color:var(--dsw-alias-label-primary)}',
      '.board-settings-text{display:flex;flex-direction:column;gap:3px;min-width:0}',
      '.board-settings-text-label{color:var(--dsw-alias-label-secondary);font-weight:400}',
      '.board-settings-input{width:100%;box-sizing:border-box;font:inherit}',
      '.board-commit-ai{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:0;row-gap:6px}',
      '.board-commit-ai-hint{color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:1.45}',
      '.board-commit-ai-hint-block{flex:1 0 100%;font-size:11px}',
      '.board-commit-ai-note{display:flex;align-items:baseline;gap:6px;flex-wrap:wrap;color:var(--dsw-alias-state-warn-primary,var(--dsw-alias-brand-primary));font-size:11px;margin-bottom:4px;word-break:break-word}',
      '.board-commit-ai-follow{margin-left:0;color:var(--dsw-alias-brand-primary);text-decoration:underline;white-space:nowrap}',
      '.board-commit-box-compact .board-commit-ai-note{flex:1 0 100%;margin-bottom:0}',
      '.board-settings-list{display:flex;flex-direction:column;gap:2px;max-height:min(46vh,360px);overflow:auto;scrollbar-width:thin;padding:2px;border:1px solid var(--dsw-alias-hairline,var(--dsw-alias-border-l1));border-radius:var(--dsw-radius-sm,6px)}',
      '.board-settings-row{display:flex;align-items:center;gap:8px;padding:3px 6px;border-radius:calc(var(--dsw-radius-sm,6px) - 2px);cursor:pointer;min-width:0}',
      '.board-settings-row:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.board-settings-check{flex:none;accent-color:var(--dsw-alias-brand-primary)}',
      '.board-settings-glyph{display:inline-flex;flex:none;color:var(--dsw-alias-label-secondary)}',
      '.board-settings-label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500}',
      '.board-root-narrow .board-settings-label{white-space:normal}',
      /* Collapsible setting sections (hand-drawn, same pattern as dsh-gitbash-shell v0.38.4). */
      '.board-fold{border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm,6px);padding:4px 12px 12px;background:var(--dsw-alias-bg-layer-1,transparent)}',
      '.board-fold .board-stack{padding-top:10px}',
      '.board-foldHead{display:flex;align-items:center;gap:8px;width:100%;appearance:none;background:none;border:0;padding:6px 0;font:inherit;font-size:13px;font-weight:600;letter-spacing:.02em;color:var(--dsw-alias-label-secondary);cursor:pointer;text-align:left}',
      '.board-foldHead:hover{color:var(--dsw-alias-label-primary)}',
      '.board-foldChevron{flex:none;display:inline-block;color:var(--dsw-alias-label-tertiary);transition:transform .16s}',
      '.board-foldChevron.board-foldChevronOpen{transform:rotate(90deg)}',
      '.board-foldTitle{min-width:0;overflow-wrap:anywhere}',
      '.board-root-narrow .board-menu-item{white-space:normal}',
      '.board-root-narrow .board-toast-text{white-space:normal}',
      '.board-toasts{position:absolute;right:8px;bottom:8px;display:flex;flex-direction:column;gap:6px;z-index:80;max-width:min(340px,92%)}',
      '.board-toast{display:flex;align-items:center;gap:8px;padding:6px 8px;border-radius:var(--dsw-radius-sm,6px);background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-layer-1));border:0;box-shadow:var(--dsw-elevation-prominent,0 8px 22px rgba(0,0,0,.32))}',
      '.board-toast-icon{display:inline-flex;flex:none;color:var(--dsw-alias-label-secondary)}',
      '.board-toast-warn .board-toast-icon{color:var(--dsw-alias-state-warn-primary,var(--dsw-alias-brand-primary))}',
      '.board-toast-ok .board-toast-icon{color:var(--dsw-alias-state-success-primary)}',
      '.board-toast-text{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500}',
      '.board-toast-action{border:none;background:transparent;color:var(--dsw-alias-brand-primary);font:inherit;font-weight:600;cursor:pointer;padding:0 2px;flex:none}',
      '.board-toast-action:hover{text-decoration:underline}',
      '.board-opchip{flex:none;padding:0 6px;border-radius:999px;corner-shape:round;background:color-mix(in srgb, var(--dsw-alias-state-warn-primary,var(--dsw-alias-brand-primary)) 20%, transparent);color:var(--dsw-alias-state-warn-primary,var(--dsw-alias-brand-primary));font-weight:500;white-space:nowrap}',
      '.board-rail-list{display:flex;flex-direction:column;gap:2px;max-height:min(50vh,300px);overflow:auto;padding:2px;border:1px solid var(--dsw-alias-hairline,var(--dsw-alias-border-l1));border-radius:var(--dsw-radius-sm,6px)}',
      '.board-rail-item{display:flex;align-items:center;gap:6px;padding:2px 4px;border-radius:calc(var(--dsw-radius-sm,6px) - 2px)}',
      '.board-rail-item:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.board-rail-item-off{opacity:.5}',
      '.board-rail-item-drag{outline:1px solid var(--dsw-alias-brand-primary)}',
      '.board-rail-grip{display:inline-flex;color:var(--dsw-alias-label-dimmed,var(--dsw-alias-label-tertiary));cursor:grab;flex:none}',
      '.board-rail-item-icon{display:inline-flex;flex:none}',
      '.board-rail-item-label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500}',
      '.board-body{flex:1;min-height:0;display:flex;overflow:hidden}',
      '.board-body-columns{flex-direction:row}',
      '.board-body-stack{flex-direction:column}',
      '.board-body-compact{flex-direction:column}',
      '.board-pane{display:flex;flex-direction:column;min-height:0;min-width:0;overflow:hidden}',
      '.board-pane-tree{width:200px;flex:0 1 auto;min-width:140px;border-right:1px solid var(--dsw-alias-border-l2);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 26%,transparent)}',
      '.board-pane-tree-stack{max-height:20%;flex:none;border-bottom:1px solid var(--dsw-alias-border-l2)}',
      '.board-pane-main{flex:1;min-width:0}',
      '.board-body-columns>.board-pane-main{flex:1 1 360px;min-width:360px}',
      '.board-pane-changes{width:290px;flex:0 1 auto;min-width:200px;border-left:1px solid var(--dsw-alias-border-l2);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 26%,transparent)}',
      '.board-pane-changes-stack{height:70%;max-height:70%;flex:none;border-bottom:1px solid var(--dsw-alias-border-l2)}',
      /* v0.26.1: both stacked chromes show history and diff in one tabbed
         window; the strip is the window's tab bar (the compact chrome also
         hosts the changes count and the tree toggle in it). */
      '.board-split-tabs{display:flex;align-items:center;gap:4px;padding:4px 6px;flex:none;border-bottom:1px solid var(--dsw-alias-border-l2)}',
      '.board-rail-badge{position:absolute;top:-1px;right:-2px;display:inline-flex;align-items:center;justify-content:center;min-width:13px;height:13px;padding:0 3px;border-radius:999px;corner-shape:round;background:var(--dsw-alias-state-warn-primary,var(--dsw-alias-brand-primary));color:var(--dsw-alias-label-primary-inverted,#fff);font-size:9px;font-weight:600;line-height:1;font-variant-numeric:tabular-nums;pointer-events:none}',
      '.board-nav-backbar{display:flex;align-items:center;gap:8px;padding:6px 10px;flex:none;border-bottom:1px solid var(--dsw-alias-border-l2);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 55%,transparent)}',
      '.board-nav-back{flex:none;padding:0 8px}',
      '.board-nav-title{flex:1;min-width:0;font-family:var(--dsw-font-mono,var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace));font-size:12px;color:var(--dsw-alias-label-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      /* v0.26.3: the tabbed window's bodies stay mounted; the inactive one is
         hidden so the history list keeps its scroll position and the detail
         keeps its expanded state. */
      '.board-tab-pane{display:flex;flex-direction:column;flex:1;min-height:0;min-width:0}',
      '.board-tab-pane-hidden{display:none}',
      '.board-compact-count{color:var(--dsw-alias-label-secondary);font-weight:500;font-size:11px;padding:0 2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:45%}',
      '.board-tab{border:none;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;font-weight:500;padding:2px 10px;border-radius:var(--dsw-radius-sm,6px);cursor:pointer;white-space:nowrap;flex:none}',
      '.board-tab:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.board-tab[data-active="true"]{background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-layer-1));color:var(--dsw-alias-label-primary)}',
      '.board-tab:disabled{opacity:.45;cursor:default}',
      '.board-tab:disabled:hover{background:transparent;color:var(--dsw-alias-label-secondary)}',
      '.board-compact-tree{max-height:22%;flex:none;border-bottom:1px solid var(--dsw-alias-border-l2)}',
      // A divider: an 8px hit area (a fingertip needs it) painted as a 1px hairline
      // that lights up on hover, focus or while dragging. touch-action:none is what
      // makes a touch drag resize the pane instead of scrolling the panel.
      '.board-gutter{flex:none;align-self:stretch;position:relative;z-index:2;touch-action:none;background:color-mix(in srgb,var(--dsw-alias-label-primary) 4%,transparent);border:0;padding:0;cursor:col-resize;transition:background .12s ease}',
      '.board-gutter:hover,.board-gutter-active{background:color-mix(in srgb,var(--dsw-alias-brand-primary) 12%,transparent)}',
      '.board-gutter-v{width:8px}',
      '.board-gutter-h{height:8px;cursor:row-resize}',
      '.board-gutter::before{content:"";position:absolute;z-index:1;border-radius:999px;corner-shape:round;background:color-mix(in srgb,var(--dsw-alias-label-secondary) 32%,transparent);opacity:1;transition:background .12s ease,opacity .12s ease}',
      '.board-gutter-v::before{top:50%;left:50%;width:4px;height:32px;transform:translate(-50%,-50%)}',
      '.board-gutter-h::before{left:50%;top:50%;width:44px;height:4px;transform:translate(-50%,-50%)}',
      '.board-gutter::after{content:"";position:absolute;background:color-mix(in srgb,var(--dsw-alias-label-secondary) 28%,var(--dsw-alias-border-l2));transition:background .12s ease}',
      '.board-gutter-v::after{top:0;bottom:0;left:50%;width:1px;margin-left:-.5px}',
      '.board-gutter-h::after{left:0;right:0;top:50%;height:1px;margin-top:-.5px}',
      '.board-gutter:hover::before,.board-gutter:focus-visible::before,.board-gutter-active::before{background:var(--dsw-alias-brand-primary);opacity:1}',
      '.board-gutter:hover::after,.board-gutter:focus-visible::after,.board-gutter-active::after{background:var(--dsw-alias-brand-primary)}',
      '.board-gutter:focus-visible{background:color-mix(in srgb,var(--dsw-alias-brand-primary) 7%,transparent);outline:1px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-1px}',
      '.board-pane-dragging,.board-pane-dragging *{user-select:none}',
      '.board-pane-dragging-v{cursor:col-resize}',
      '.board-pane-dragging-h{cursor:row-resize}',
      '.board-seg{display:inline-flex;gap:2px;padding:3px;border-radius:var(--dsw-radius-lg,8px);background:var(--dsw-alias-bg-module-platform,var(--dsw-alias-bg-layer-2));border:0;flex:none;box-sizing:border-box}',
      '.board-seg-item{border:none;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-weight:500;padding:2px 10px;border-radius:var(--dsw-radius-sm,6px);cursor:pointer;white-space:nowrap}',
      '.board-seg-item:hover{color:var(--dsw-alias-label-primary)}',
      '.board-seg-item[data-active="true"]{background:var(--dsw-alias-bg-layer-3,var(--dsw-alias-bg-base));border:0.5px solid var(--dsw-alias-border-l3,var(--dsw-alias-border-l2));color:var(--dsw-alias-label-primary)}',
      /* Issue #25: four flags do not fit on one line in every dictionary. */
      '.board-merge-dialog .board-seg{display:flex;flex-wrap:wrap}',
      '.board-merge-hint{font-size:12px;line-height:1.5}',
      '.board-search{padding:4px 6px;flex:none}',
      '.board-input{width:100%;box-sizing:border-box;padding:4px 6px;border-radius:var(--dsw-radius-sm,6px);border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;outline:none}',
      '.board-input::placeholder{color:var(--dsw-alias-label-tertiary)}',
      '.board-input:focus{border-color:var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary))}',
      '.board-input-compact{padding:3px 6px}',
      '.board-picker{display:flex;flex-direction:column;gap:2px;padding:12px;overflow:auto;flex:1;min-height:0}',
      '.board-picker-title{color:var(--dsw-alias-label-primary);font-weight:600;margin-bottom:2px}',
      '.board-picker-sub{color:var(--dsw-alias-label-tertiary);margin-bottom:8px;word-break:break-all}',
      '.board-picker-row{display:flex;align-items:center;gap:8px;width:100%;text-align:left;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;padding:6px 8px;border-radius:var(--dsw-radius-sm,6px);cursor:pointer}',
      '.board-picker-row:hover{background:var(--dsw-alias-interactive-bg-hover);border-color:var(--dsw-alias-brand-primary)}',
      '.board-picker-icon{display:inline-flex;color:var(--dsw-alias-label-secondary);flex:none}',
      '.board-picker-name{flex:none;font-weight:600}',
      '.board-picker-kind{color:var(--dsw-alias-label-tertiary);flex:none}',
      '.board-picker-path{color:var(--dsw-alias-label-tertiary);margin-left:auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:50%}',
      /* v0.27 searchable repo / branch picker (panel header + composer pill).
         The list scrolls, the search field stays pinned on top.
         v0.27.1: the composer popover follows dsh-any-background's input
         opacity (--dsh-any-op-menu-cordis) instead of pinning a solid layer.
         v0.27.2: the search strip and input are transparent on purpose. They
         used to inherit a pinned --dsw-alias-bg-layer-* from .board-cs-menu,
         which stacked a second solid surface over the menu and ignored the
         plugin's alpha (white field, wallpaper nowhere in sight).
         The popover itself stacks the plugin fill one extra time: 37% alpha
         alone leaves the list too ghostly over a busy wallpaper, while a
         second 37% pass reads as a surface without becoming opaque. This is
         unconditional (the plugin may keep input blur at 0, so there is no
         html.dab-input-frost marker); without the plugin the extra layer is
         transparent over the stock opaque fallback. */
      '.board-pick{display:flex;flex-direction:column;gap:2px;width:300px;max-width:100%;min-height:0;color:var(--dsw-alias-label-primary)}',
      /* Reserve the 2px focus outline plus its 2px offset inside the menu's
         scrollport; keep this strip from shrinking when the list is tall. */
      '.board-pick-search{position:sticky;top:0;z-index:1;flex:none;padding:4px 4px 6px;background:transparent}',
      /* v0.27.2: the search field never paints its own fill. It sits directly on
         the popover surface, so it fades and frosts with the menu instead of
         stacking a second opaque layer over it (the old layer pin made this
         field solid white while the Git panel's commit box stayed transparent). */
      '.board-pick-input{background:transparent}',
      '.board-pick-list{display:flex;flex-direction:column;gap:1px;overflow:auto;scrollbar-width:thin;min-height:0;max-height:300px;overscroll-behavior:contain}',
      '.board-pick-row{display:flex;align-items:center;gap:6px;width:100%;box-sizing:border-box;padding:4px 8px;border:none;border-radius:var(--dsw-radius-sm,6px);background:transparent;color:inherit;font:inherit;font-size:13px;text-align:left;cursor:pointer;min-width:0}',
      '.board-pick-row:hover:not(:disabled),.board-pick-folder:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.board-pick-row-active{background:var(--dsw-alias-interactive-bg-hover)}',
      '.board-pick-row-current{color:var(--dsw-alias-brand-primary)}',
      '.board-pick-row-disabled{opacity:.45;cursor:default}',
      '.board-pick-row-head{font-weight:600}',
      '.board-pick-folder{display:flex;align-items:center;gap:5px;width:100%;box-sizing:border-box;padding:3px 8px;border:none;border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;text-align:left;cursor:pointer;min-width:0}',
      '.board-pick-chevron{display:inline-flex;flex:none;transition:transform .12s ease;opacity:.6}',
      '.board-pick-chevron-open{transform:rotate(90deg)}',
      '.board-pick-main{display:flex;flex-direction:column;min-width:0;flex:1}',
      '.board-pick-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.board-pick-sub{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-tertiary);font-size:10px;line-height:12px}',
      '.board-pick-icon{display:inline-flex;flex:none}',
      '.board-pick-badge{margin-left:auto;flex:none;max-width:90px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:0 6px;border-radius:999px;corner-shape:round;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);font-size:10px;line-height:16px}',
      '.board-pick-note{flex:none;color:var(--dsw-alias-label-tertiary);font-size:11px}',
      '.board-pick-count{margin-left:auto;flex:none;color:var(--dsw-alias-label-tertiary);font-size:11px;font-variant-numeric:tabular-nums}',
      '.board-pick-empty{padding:10px 8px;color:var(--dsw-alias-label-tertiary);font-size:12px}',
      /* v0.31 manual checkout entry: one collapsed button, then a small form
         pinned under the scrolling list. */
      '.board-pick-manual{margin-top:4px;padding-top:6px;border-top:1px solid var(--dsw-alias-border-l2);flex:none}',
      '.board-pick-manual-open{display:flex;align-items:center;gap:6px;width:100%;box-sizing:border-box;padding:4px 8px;border:none;border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;text-align:left;cursor:pointer}',
      '.board-pick-manual-open:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.board-pick-manual-form{display:flex;align-items:center;gap:4px;min-width:0}',
      '.board-pick-manual-input{flex:1;min-width:0}',
      '.board-pick-manual-error{margin-top:4px;color:var(--dsw-alias-state-error-primary,var(--dsw-alias-state-warn-primary));font-size:11px;overflow-wrap:anywhere}',
      '.board-cs-menu.board-cs-picker{width:300px;min-width:260px;max-width:340px;max-height:360px;padding:4px;overflow:hidden;background-color:var(--dsh-any-op-menu-cordis,var(--dsw-static-neutral-bluish-00,#fff));background-image:linear-gradient(var(--dsh-any-op-menu-cordis,transparent),var(--dsh-any-op-menu-cordis,transparent))}',
      /* position:relative: the marquee box paints against this wrapper (the
         scroll container is offset by the search field — same rule as
         .board-history above). */
      '.board-tree{display:flex;flex-direction:column;min-height:0;flex:1;position:relative}',
      '.board-tree-scroll{flex:1;overflow:auto;padding:6px 4px 10px;scrollbar-width:thin}',
      '.board-section{display:flex;flex-direction:column}',
      // Section headers can be buttons or divs; include padding in their 100% width.
      '.board-section-head{display:flex;align-items:center;gap:4px;box-sizing:border-box;width:100%;padding:5px 8px;border:none;background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-weight:600;cursor:pointer;text-align:left;border-radius:var(--dsw-radius-sm,6px);font-size:11px;letter-spacing:.03em}',
      '.board-section-head-static{cursor:default;padding-left:20px}',
      '.board-section-head:hover{color:var(--dsw-alias-label-primary)}',
      '.board-changes-head{cursor:default;gap:4px;flex:none;height:auto;min-height:38px;padding:6px 10px;box-sizing:border-box;font-size:12.5px;font-weight:600;color:var(--dsw-alias-label-primary);border-bottom:1px solid var(--dsw-alias-border-l2)}',
      '.board-section-toggle{display:flex;align-items:center;gap:4px;flex:1;min-width:0;padding:0;border:none;background:transparent;color:inherit;font:inherit;font-weight:600;cursor:pointer;text-align:left}',
      '.board-folder{display:flex;flex-direction:column}',
      '.board-branch-folder{display:flex;flex-direction:column}',
      '.board-row-picked{background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover));color:var(--dsw-alias-label-primary);box-shadow:inset 2px 0 0 var(--dsw-alias-brand-primary)}',
      '.board-folder-head{display:flex;align-items:center;gap:6px;box-sizing:border-box;width:100%;padding:0 8px 0 6px;height:22px;border:none;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11.5px;cursor:pointer;text-align:left;margin:0 4px;border-radius:var(--dsw-radius-sm,6px)}',
      '.board-folder-head:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}',
      '.board-folder-name{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.board-count{margin-left:auto;opacity:.6;font-weight:400}',
      /* v0.26.2: the changes head is the one count that belongs to the WORD, not
         to the right edge — .board-count pushes itself to the far right (fine for the
         branch groups), so the changes header opts back in to sitting right after
         its title (user report: the number floated in the middle of the row). */
      '.board-changes-head .board-count{margin-left:0;display:inline-flex;align-items:center;justify-content:center;min-width:20px;height:18px;padding:0 6px;border-radius:999px;corner-shape:round;background:color-mix(in srgb,var(--dsw-alias-brand-primary) 11%,transparent);color:var(--dsw-alias-brand-primary);font-size:11px;font-weight:600;line-height:1;opacity:1;font-variant-numeric:tabular-nums}',
      '.board-chevron{display:inline-flex;transform:rotate(-90deg);transition:transform .12s ease}',
      '.board-chevron-open{transform:rotate(0deg)}',
      '.board-row{display:flex;align-items:center;gap:5px;box-sizing:border-box;padding:2px 8px;cursor:pointer;white-space:nowrap;overflow:hidden}',
      '.board-row:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      /* v0.19.3: the HEAD section row behaves like a branch row (click
         selects, double-click browses, right-click menus) — same hover cue. */
      '.board-head-branch{cursor:pointer;transition:background .12s}',
      '.board-head-branch:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.board-row-head{color:var(--dsw-alias-state-warn-primary,var(--dsw-alias-brand-primary))}',
      /* v0.19.5: the v0.19.4 mix folded the row's own TEXT color in, and on
         the dark theme that text is near-white — 42% of it whitewashed the
         fill over bright wallpapers (user report). Keep the mix SHAPE (58%
         alias tint + 42% OPAQUE gray = the >=.42 alpha floor that keeps the
         pick readable through any-background's transparency/frost) but mix a
         THEME-AWARE NEUTRAL GRAY instead of the text color: light theme mixes
         the host's pale highlight gray (bluish-75 — the light hover-solid
         tone), dark theme mixes charcoal (bluish-800 — the dark hover-solid
         tone) via the host's body[data-ds-dark-theme] switch. Selection reads
         as gray on both themes, wallpaper/frost stays visible, never white. */
      '.board-row-selected{background:color-mix(in srgb,var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover)) 58%,var(--dsw-static-neutral-bluish-75,var(--dsw-alias-bg-layer-3)) 42%);color:var(--dsw-alias-label-primary);box-shadow:inset 2px 0 0 var(--dsw-alias-brand-primary)}',
      /* v0.21.2: the checked-out row is amber; selecting it must not wash that
         out to primary — the selection is a frame, not a recolour. */
      '.board-row-head.board-row-selected{color:var(--dsw-alias-state-warn-primary,var(--dsw-alias-brand-primary))}',
      /* v0.21.2 (user): on the dark theme the 58/42 charcoal mix still read as
         a bright frame over a wallpaper — the selection should be a BLACK frame
         that the wallpaper shows through, not a lit one. rgba(0,0,0,.55) is
         opaque enough to hold the amber/primary label, transparent enough to
         stay in the any-background story. The light theme keeps the host gray. */
      'body[data-ds-dark-theme] .board-row-selected{background:rgba(0,0,0,.55)}',
      '.board-row-remote .board-row-label{color:var(--dsw-alias-label-secondary);font-weight:500}',
      '.board-row-tag .board-row-label{color:var(--dsw-alias-state-warn-primary,var(--dsw-alias-brand-primary));font-weight:500}',
      '.board-row-head .board-row-label{font-weight:600}',
      '.board-row-icon{display:inline-flex;flex:none;opacity:.9}',
      '.board-row-label{overflow:hidden;text-overflow:ellipsis;flex:1;min-width:0;font-weight:500}',
      // Inline tracking target (issue #18): flex:none so it never starves the
      // label, capped and ellipsised so a long origin/… cannot push the badges.
      '.board-row-sub{color:var(--dsw-alias-label-tertiary);font-size:11px;flex:none;max-width:45%;overflow:hidden;text-overflow:ellipsis;letter-spacing:.01em}',
      '.board-row-dir{margin-left:auto;opacity:1;font-size:11px;color:var(--dsw-alias-label-tertiary)}',
      '.board-badge{font-size:10px;padding:0 6px;border-radius:999px;corner-shape:round;background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary);flex:none;font-weight:500;line-height:16px}',
      /* Ahead/behind colours + size (user request): pending pushes read green,
         pending pulls read blue — the same semantics in the tree rows and the
         top bar. 12px/600 keeps the counts legible at a glance. */
      '.board-badge-ahead,.board-track-ahead{color:var(--dsw-alias-state-success-primary);font-size:12px;font-weight:600}',
      '.board-badge-behind,.board-track-behind{color:var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary));font-size:12px;font-weight:600}',
      '.board-badge.board-badge-ahead,.board-badge.board-badge-behind{padding:0 6px}',
      '.board-badge-muted{opacity:.8}',
      '.board-badge-worktree{padding:0 3px;display:inline-flex;align-items:center;height:14px}',
      /* position:relative: the marquee box (rubber-band selection) paints
         against this wrapper — the scroll container below is offset by the
         filter bar, and painting from the wrong rect was the v0.19.2 drift. */
      '.board-history{display:flex;flex-direction:column;min-height:0;flex:1;position:relative}',
      '.board-history-scroll{flex:1;overflow:auto;scrollbar-width:thin}',
      // The row's left edge follows the bars above it (filter row / compact
      // switch: 4px 6px padding), so the time column and the graph start on the
      // same inset as the input box instead of flush against the pane edge.
      // border-box pins the rendered height to HISTORY_ROW_H (28px) exactly.
      '.board-commit{display:flex;align-items:center;gap:8px;box-sizing:border-box;padding:0 10px;cursor:pointer;height:28px;overflow:hidden}',
      '.board-commit:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      /* Same theme-aware gray mix as .board-row-selected (see it). */
      '.board-commit-selected{background:color-mix(in srgb,var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover)) 58%,var(--dsw-static-neutral-bluish-75,var(--dsw-alias-bg-layer-3)) 42%);color:var(--dsw-alias-label-primary);box-shadow:inset 2px 0 0 var(--dsw-alias-brand-primary)}',
      'body[data-ds-dark-theme] .board-commit-selected{background:color-mix(in srgb,var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover)) 58%,var(--dsw-static-neutral-bluish-800,var(--dsw-alias-bg-layer-3)) 42%)}',
      // A favorited branch renders its star SOLID (BranchRow adds this class
      // and flips the tone to warn) — the hollow green HEAD star read as
      // "not favorited" (v0.18.5).
      '.board-star-filled svg path{fill:currentColor}',
      // Rows nested under a dir-group folder head are indented and drop the
      // trailing directory repeat, so the grouping reads as a tree.
      /* Nested rows indent inline (26px base + 12px per tree depth) — the CSS
         class only marks them for tests/probes. */
      '.board-graph{flex:none}',
      '.board-commit-date{color:var(--dsw-alias-label-tertiary);flex:none;width:54px;font-variant-numeric:tabular-nums;font-weight:400;font-size:12px}',
      /* Absolute mode (#26): `YYYY/MM/DD HH:mm` is the widest shape, and a fixed
         width keeps every row's author/graph columns aligned. */
      '.board-commit-date[data-format="absolute"]{width:116px}',
      '.board-commit-author{color:var(--dsw-alias-label-secondary);flex:none;width:88px;overflow:hidden;text-overflow:ellipsis;font-weight:500;font-size:12px}',
      '.board-commit-subject{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500;letter-spacing:.01em;color:var(--dsw-alias-label-primary)}',
      '.board-commit-fill{flex:1 1 0;min-width:0}',
      '.board-ref{font-size:10px;padding:0 6px;border-radius:999px;corner-shape:round;background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary);flex:none;max-width:130px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600;line-height:16px;letter-spacing:.01em}',
      '.board-ref-head{color:var(--dsw-alias-state-success-primary);background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 15%,transparent)}',
      '.board-ref-local{color:var(--dsw-alias-brand-primary);background:color-mix(in srgb,var(--dsw-alias-brand-primary) 13%,transparent)}',
      '.board-ref-remote{color:var(--dsw-alias-state-business-primary,#b083f0);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#b083f0) 15%,transparent)}',
      '.board-ref-tag{color:var(--dsw-alias-state-warn-primary,var(--dsw-alias-brand-primary));background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,var(--dsw-alias-brand-primary)) 16%,transparent)}',
      '.board-ref-more{color:var(--dsw-alias-label-tertiary);cursor:pointer;background:transparent}',
      '.board-filters{display:flex;align-items:center;gap:4px;padding:7px 10px;flex:none;min-width:0;border-bottom:1px solid var(--dsw-alias-border-l2);overflow:visible}',
      '.board-filter-text{flex:1 1 auto;min-width:0;width:auto}',
      '.board-filter-select{flex:none;max-width:118px;appearance:none;-webkit-appearance:none;background:var(--dsw-alias-interactive-bg-hover);border:1px solid transparent;border-radius:var(--dsw-radius-sm,6px);color:var(--dsw-alias-label-secondary);font:inherit;font-weight:500;height:26px;padding:0 8px;cursor:pointer;text-overflow:ellipsis;display:inline-flex;align-items:center;gap:3px;font-size:12px;transition:background .12s ease,color .12s ease}',
      '.board-filter-select:hover{background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover));color:var(--dsw-alias-label-primary);border-color:transparent}',
      '.board-filter-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:96px}',
      '.board-filter-on{color:var(--dsw-alias-brand-primary);border-color:transparent;background:color-mix(in srgb,var(--dsw-alias-brand-primary) 12%,transparent)}',
      '.board-filter-path{flex:0 1 112px;min-width:70px;display:flex}',
      '.board-load-more{margin:6px auto;display:block;padding:4px 14px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;cursor:pointer;corner-shape:round;font-size:12px;font-weight:500;transition:background .12s ease,color .12s ease}',
      '.board-load-more:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.board-empty{padding:24px 16px;text-align:center;color:var(--dsw-alias-label-tertiary);font-weight:400;font-size:12.5px}',
      /* Slow-load diagnostics: only the first load of a cold repository is
         traced, and the strip itself waits LOAD_TRACE_SLOW_MS, so a normal
         sub-second open never sees it. Segments are the progress bar. */
      '.board-loadtrace{display:flex;flex-direction:column;gap:4px;padding:6px 8px;flex:none;border-bottom:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2,transparent);color:var(--dsw-alias-label-secondary);font-weight:500}',
      '.board-loadtrace-head{display:flex;align-items:center;gap:8px;min-width:0}',
      '.board-loadtrace-title{color:var(--dsw-alias-label-primary);font-weight:600;white-space:nowrap}',
      '.board-loadtrace-elapsed{color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums;white-space:nowrap}',
      '.board-loadtrace-copy{flex:none}',
      '.board-loadbar{display:flex;gap:2px;height:4px;border-radius:var(--dsw-radius-xs,4px);overflow:hidden;background:var(--dsw-alias-border-subtle,var(--dsw-alias-border-l2))}',
      '.board-loadseg{flex:1;min-width:4px;background:var(--dsw-alias-border-l2);transition:background .2s}',
      '.board-loadseg[data-state="waiting"],.board-loadseg[data-state="skipped"]{background:var(--dsw-alias-border-l2)}',
      '.board-loadseg[data-state="active"]{background:var(--dsw-alias-brand-primary);animation:board-load-pulse 1.2s ease-in-out infinite}',
      '.board-loadseg[data-state="done"]{background:var(--dsw-alias-state-success-primary)}',
      '.board-loadseg[data-state="error"]{background:var(--dsw-alias-state-error-primary)}',
      '.board-loadtrace-detail{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}',
      '@keyframes board-load-pulse{0%,100%{opacity:.45}50%{opacity:1}}',
      '.board-changes{display:flex;flex-direction:column;min-height:0;flex:1;position:relative}',
      '.board-changes-body{display:flex;flex-direction:column;min-height:0;flex:1;overflow:hidden}',
      '.board-changes-list{flex:1;overflow:auto;min-height:0;scrollbar-width:thin}',
      /* Multi-select chrome (issue #13). The marquee box is anchored to the
         VIEWPORT-space .board-changes (invariant 13: position:fixed would be
         captured by the workbench's contain:layout and flung off-panel). */
      '.board-marquee{position:absolute;border:1px solid var(--dsw-alias-brand-primary);background:color-mix(in srgb,var(--dsw-alias-brand-primary) 14%,transparent);pointer-events:none;z-index:6}',
      /* The selection action bar (v0.19.1 redesign). It used to FLOAT over the
         top of the list (absolute, v0.18.3): that covered the group head and
         the first rows, and on transparency skins (dsh-any-background) its
         background went see-through, so its own text blended into the rows
         underneath — unreadable. Now it is an IN-FLOW island between the list
         and the composer: nothing is covered, and a first selection only
         shrinks the viewport bottom edge (scrollTop untouched), which keeps
         the v0.18.3 dblclick precision. The surface rides the official menu
         token; data-cordis-panel (set at the render site) lets transparency
         skins sync it exactly like the official menus. */
      /* Local alias restore: dsh-any-background re-declares --dsw-alias-bg-layer-1/2/3
         on [data-conversation-composer-overlay] (the session seat) as its trajectory
         vars, which are absent when that feature is off — the seat inherits
         guaranteed-invalid values, and var() fallbacks do NOT rescue IVCT, so the
         whole background chain below resolves to transparent. Re-declaring the two
         aliases from the official static token — the exact source the LIGHT
         theme's own alias defs point at — makes the chain valid again regardless
         of any-bg's injection state. static never varies by theme, so this only
         reproduces the LIGHT surface; the dark override right below re-pins the
         same aliases to the dark theme's own sources (layer-1→bluish-875,
         layer-2→bluish-850). Without that override every dark theme renders
         white surfaces under light text here (issue #15, 1.13:1). */
      '.board-selection-bar{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:5px 10px;margin:6px 0;font-size:11px;line-height:16px;border-radius:var(--dsw-radius-sm,6px);background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary)}',
      '.board-selection-bar .board-link{margin-left:0;padding:2px 0}',
      '.board-selection-bar .board-link-danger{color:var(--dsw-alias-state-error-primary)}',
      '.board-selection-count{color:var(--dsw-alias-label-secondary);white-space:nowrap}',
      /* Focusable lists keep their own selection highlight as the focus
         indicator, so the container ring is suppressed. */
      '.board-changes-list:focus-visible,.board-tree:focus-visible,.board-history-scroll:focus-visible{outline:none}',
      '.board-group{display:flex;flex-direction:column}',
      '.board-group-head{display:flex;align-items:center;gap:8px;box-sizing:border-box;padding:0 10px;height:22px;color:var(--dsw-alias-label-secondary);font-size:12px;font-weight:600;letter-spacing:.02em}',
      '.board-group-head-staged{color:var(--dsw-alias-label-primary);background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 10%,transparent);border-radius:var(--dsw-radius-xs,4px)}',
      '.board-group-head-unstaged,.board-group-head-untracked{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,var(--dsw-alias-brand-primary)) 8%,transparent);border-radius:var(--dsw-radius-xs,4px)}',
      '.board-group-head-conflicted{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent);border-radius:var(--dsw-radius-xs,4px)}',
      '.board-group-head-staged .board-count{color:var(--dsw-alias-state-success-primary);opacity:1}',
      '.board-group-dot{flex:none;width:6px;height:6px;border-radius:999px;corner-shape:round;background:var(--dsw-alias-label-tertiary)}',
      '.board-group-dot-staged{background:var(--dsw-alias-state-success-primary)}',
      '.board-group-dot-unstaged{background:var(--dsw-alias-state-warn-primary,var(--dsw-alias-brand-primary))}',
      '.board-group-dot-untracked{background:var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary))}',
      '.board-group-dot-conflicted{background:var(--dsw-alias-state-error-primary)}',
      '.board-group-dot-ignored{background:var(--dsw-alias-label-tertiary)}',
      '.board-link{margin-left:auto;border:none;background:transparent;color:var(--dsw-alias-brand-primary);font:inherit;cursor:pointer;padding:0;flex:none}',
      '.board-link:hover{text-decoration:underline}',
      '.board-row-file{gap:6px;height:24px;box-sizing:border-box}',
      '.board-row-file[data-group="staged"]:not(.board-row-selected){background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 8%,transparent);box-shadow:inset 2px 0 0 var(--dsw-alias-state-success-primary)}',
      '.board-row-file[data-group="staged"]:not(.board-row-selected):hover{background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 14%,transparent)}',
      '.board-row-file[data-group="unstaged"]:not(.board-row-selected),.board-row-file[data-group="untracked"]:not(.board-row-selected){background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,var(--dsw-alias-brand-primary)) 6%,transparent)}',
      '.board-row-file[data-group="unstaged"]:not(.board-row-selected):hover,.board-row-file[data-group="untracked"]:not(.board-row-selected):hover{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,var(--dsw-alias-brand-primary)) 12%,transparent)}',
      '.board-row-file[data-group="conflicted"]:not(.board-row-selected){background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 8%,transparent);box-shadow:inset 2px 0 0 var(--dsw-alias-state-error-primary)}',
      '.board-file-status{flex:none;width:14px;text-align:center;font-weight:700;font-size:10px;color:var(--dsw-alias-state-warn-primary,var(--dsw-alias-label-secondary))}',
      '.board-file-status-A{color:var(--dsw-alias-state-success-primary)}',
      '.board-file-status-D{color:var(--dsw-alias-state-error-primary)}',
      '.board-file-status-R{color:var(--dsw-alias-brand-primary)}',
      '.board-file-status-U{color:var(--dsw-alias-label-tertiary)}',
      '.board-file-status-I{color:var(--dsw-alias-label-tertiary)}',
      '.board-stat-add{color:var(--dsw-alias-state-success-primary);flex:none;font-variant-numeric:tabular-nums;font-size:11.5px;font-weight:500}',
      '.board-stat-del{color:var(--dsw-alias-state-error-primary);flex:none;font-variant-numeric:tabular-nums;font-size:11.5px;font-weight:500}',
      '.board-mini{display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;border:none;border-radius:var(--dsw-radius-xs,4px);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;opacity:.35;flex:none;padding:0;transition:opacity .12s ease,background .12s ease,color .12s ease}',
      '.board-row:hover .board-mini,.board-row:focus-within .board-mini,.board-row-selected .board-mini{opacity:1}',
      '.board-mini:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.board-mini-discard{margin-left:4px}',
      '.board-mini.board-mini-discard:hover{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 12%,transparent);color:var(--dsw-alias-state-error-primary)}',
      '.board-commit-box{flex:none;padding:10px;display:flex;flex-direction:column;gap:8px;border-top:1px solid var(--dsw-alias-border-l2);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 40%,transparent)}',
      '.board-commit-box-compact{position:relative;flex-direction:row;align-items:center;gap:6px;padding:4px 6px;flex-wrap:wrap}',
      '.board-commit-compact-extra{flex:1 0 100%;display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.board-commit-more-toggle{width:24px;padding:0;justify-content:center}',
      '.board-commit-more-toggle[aria-expanded="true"]{background:color-mix(in srgb,var(--dsw-alias-brand-primary) 12%,transparent);color:var(--dsw-alias-brand-primary)}',
      '.board-textarea{width:100%;box-sizing:border-box;min-height:64px;resize:vertical;padding:8px 10px;border-radius:var(--dsw-radius-sm,6px);border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;outline:none;font-size:12.5px;line-height:1.5;transition:border-color .12s ease,box-shadow .12s ease}',
      '.board-textarea::placeholder{color:var(--dsw-alias-label-tertiary)}',
      '.board-textarea:focus{border-color:var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary));box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-brand-primary) 13%,transparent)}',
      '.board-commit-actions{display:flex;align-items:center;justify-content:flex-end;flex-wrap:wrap;gap:6px}',
      '.board-commit-actions .board-btn-primary{margin-left:0}',
      '.board-check{display:inline-flex;align-items:center;gap:4px;color:var(--dsw-alias-label-secondary);cursor:pointer;font-size:12px;line-height:1.4}',
      '.board-btn{padding:0 12px;border-radius:var(--dsw-radius-sm,6px);border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-weight:500;cursor:pointer;flex:none;height:28px;font-size:12.5px;transition:background .12s ease,border-color .12s ease,opacity .12s ease}',
      '.board-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}',
      '.board-btn:disabled{opacity:.45;cursor:default}',
      '.board-btn-small{padding:0 9px;font-size:11.5px;height:24px}',
      '.board-btn-primary{margin-left:auto;background:var(--dsw-alias-button-primary-fill,var(--dsw-alias-brand-primary));border-color:transparent;color:var(--dsw-alias-label-primary-inverted,#fff);font-weight:600}',
      '.board-btn-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover,var(--dsw-alias-brand-primary))}',
      '.board-btn-danger{background:var(--dsw-alias-state-error-primary);border-color:transparent;color:var(--dsw-alias-label-primary-inverted,#fff)}',
      '.board-detail{display:flex;flex-direction:column;min-height:0;flex:1;overflow:auto;scrollbar-width:thin;padding:6px 8px;gap:6px}',
      '.board-pick-list>*,.board-settings-list>*,.board-rail-list>*,.board-detail>*{flex:0 0 auto}',
      '.board-detail-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.board-detail-author,.board-detail-date{color:var(--dsw-alias-label-tertiary)}',
      '.board-detail-subject{font-weight:600;white-space:pre-wrap}',
      '.board-detail-body{margin:0;white-space:pre-wrap;color:var(--dsw-alias-label-secondary);font:inherit}',
      '.board-detail-files-head{font-weight:600;margin-top:4px}',
      '.board-detail-files{display:flex;flex-direction:column}',
      '.board-mono{font-family:var(--dsw-font-mono,var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace));font-variant-numeric:tabular-nums}',
      '.board-diff-pane{flex:none;max-height:55%;display:flex;flex-direction:column;min-height:0;border-top:1px solid var(--dsw-alias-border-l2)}',
      '.board-diff-pane-fill{flex:1;max-height:none;border-top:none}',
      '.board-diff-head{display:flex;align-items:center;gap:8px;padding:3px 8px;color:var(--dsw-alias-label-tertiary);flex:none;min-width:0}',
      '.board-diff-path{display:flex;align-items:center;overflow:hidden;flex:1;min-width:0}',
      '.board-diff-seg{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:2px 3px;border-radius:var(--dsw-radius-sm,6px);cursor:default}',
      '.board-diff-seg:hover{background:var(--dsw-alias-interactive-bg-hover);text-decoration:underline}',
      '.board-diff-sep{flex:none;opacity:.5;padding:0 1px}',
      '.board-diff-action{display:inline-flex;flex:none;align-items:center}',
      '.board-diff{flex:1;overflow:auto;font-family:var(--dsw-font-mono,var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace));font-size:calc(12px + var(--dsh-code-font-delta, 0px));line-height:1.5;font-weight:500;min-height:0}',
      '.board-diff-line{display:flex;gap:8px;padding:0 6px;white-space:pre}',
      '.board-diff-gutter{width:32px;flex:none;text-align:right;color:var(--dsw-alias-label-dimmed,var(--dsw-alias-label-tertiary));user-select:none}',
      '.board-diff-text{white-space:pre-wrap;word-break:break-word;flex:1;min-width:0}',
      '.board-diff-add{background:color-mix(in srgb, var(--dsw-alias-state-success-primary) 16%, transparent)}',
      '.board-diff-del{background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 16%, transparent)}',
      '.board-diff-hunk{color:var(--dsw-alias-brand-primary);background:color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent)}',
      '.board-diff-meta{color:var(--dsw-alias-label-tertiary)}',
      /* Host-rendered diff (ui-primitives DiffBlock): the host box keeps the
         pane's scroll contract (everything renders, the pane scrolls), and the
         card's own 16px vertical margin is tightened to the panel rhythm. */
      '.board-diff-host{flex:1;overflow:auto;min-height:0}',
      '.board-diff-card{margin:4px 6px 8px;font-size:calc(12px + var(--dsh-code-font-delta, 0px))}',
      /* File-type glyphs lead every change row (v0.14); a transparent-theme
         host still tints them through the component's own category colors. */
      '.board-file-icon{flex:none;opacity:.95}',
      '.board-overlay{position:absolute;inset:0;padding:8px;box-sizing:border-box;background:var(--dsw-alias-bg-mask-1,rgba(0,0,0,.42));-webkit-backdrop-filter:var(--dsw-mask-blur,none);backdrop-filter:var(--dsw-mask-blur,none);display:flex;align-items:center;justify-content:center;z-index:60}',
      '.board-dialog{box-sizing:border-box;min-width:min(240px,100%);max-width:min(420px,94%);max-height:100%;overflow:auto;background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-layer-1));border:0;border-radius:var(--dsw-radius-panel,12px);padding:14px;display:flex;flex-direction:column;gap:10px;box-shadow:var(--dsw-elevation-prominent,0 12px 32px rgba(0,0,0,.35))}',
      /* Git-output drawer (VS Code showOutput): panel-internal absolute bottom
         sheet (invariant 13). */
      '.board-gitlog{position:absolute;left:0;right:0;bottom:0;z-index:55;height:46%;min-height:132px;display:flex;flex-direction:column;background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-layer-1));border-radius:var(--dsw-radius-panel,12px) var(--dsw-radius-panel,12px) 0 0;box-shadow:var(--dsw-elevation-prominent,0 -8px 28px rgba(0,0,0,.3))}',
      '.board-gitlog-head{display:flex;align-items:center;gap:4px;padding:8px 14px 6px;flex:none}',
      '.board-gitlog-title{font-weight:600}',
      '.board-gitlog-empty{padding:10px 14px;color:var(--dsw-alias-label-tertiary)}',
      '.board-gitlog-body{flex:1;min-height:0;overflow:auto;padding:0 14px 10px;font-weight:400}',
      '.board-gitlog-row{padding:6px 0;border-top:1px solid var(--dsw-alias-border-l1,transparent)}',
      '.board-gitlog-row-bad .board-gitlog-code{color:var(--dsw-alias-state-error-primary);font-weight:700}',
      '.board-gitlog-meta{display:flex;gap:8px;align-items:baseline;flex-wrap:wrap}',
      '.board-gitlog-code{color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}',
      '.board-gitlog-ms{color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}',
      '.board-gitlog-at{color:var(--dsw-alias-label-tertiary);font-size:calc(11px + var(--dsh-content-font-delta-secondary, 0px))}',
      '.board-gitlog-argv{font-weight:600;word-break:break-all}',
      '.board-gitlog-pre{margin:4px 0 0;padding:6px 8px;border-radius:var(--dsw-radius-md,6px);background:var(--dsw-alias-bg-layer-3,var(--dsw-alias-bg-layer-2));overflow:auto;max-height:160px;white-space:pre-wrap;word-break:break-all;font-size:calc(11px + var(--dsh-code-font-delta, 0px))}',
      '.board-dialog-wide{min-width:min(360px,92%)}',
      '.board-settings-dialog{width:min(540px,94%);max-height:min(84vh,640px);display:flex;flex-direction:column}',
      '.board-settings-dialog-head{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:8px}',
      '.board-settings-dialog-head .board-dialog-title{margin-bottom:0}',
      '.board-settings-tabs{display:inline-flex;align-items:center;gap:2px;padding:2px;border-radius:var(--dsw-radius-md,6px);background:var(--dsw-alias-interactive-bg-hover)}',
      '.board-settings-tab{border:0;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;font-weight:500;padding:4px 10px;border-radius:var(--dsw-radius-sm,6px);cursor:pointer;transition:background-color .14s ease,color .14s ease}',
      '.board-settings-tab:hover{color:var(--dsw-alias-label-primary)}',
      '.board-settings-tab-active{background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary)}',
      '.board-settings-dialog-body{flex:1;min-height:0;overflow:auto;padding-right:2px}',
      '.board-settings-embedded .board-card-body{padding:0}',
      '.board-dialog-title{font-weight:600}',
      '.board-dialog-text{color:var(--dsw-alias-label-secondary);white-space:pre-wrap}',
      '.board-dialog-actions{display:flex;justify-content:flex-end;gap:8px}',
      '.board-dialog-actions .board-btn-primary{margin-left:0}',
      /* The wrapper carries the panel-relative anchor and the outside-click ref,
         plus the ONLY percentage widths (its containing block is .board-root, so
         `max-width` resolves against the panel — on the card it would resolve
         against the shrink-to-fit wrapper and collapse the menu, cutting labels).
         The submenu is a second card offset to the parent card's edge, flipping
         left when the panel runs out of room (see ContextMenu.openSub). */
      '.board-menu-wrap{position:absolute;z-index:70;width:max-content;max-width:calc(100% - 8px)}',
      '.board-menu{box-sizing:border-box;min-width:200px;max-height:calc(100% - 8px);padding:4px;border:0;border-radius:var(--dsw-radius-md,6px);background:transparent;box-shadow:var(--dsw-elevation-prominent,0 10px 28px rgba(0,0,0,.35));--dsw-elevation-stroke-color:var(--dsw-alias-border-l1);isolation:isolate;display:flex;flex-direction:column}',
      '.board-menu-sub{position:absolute;min-width:180px;max-width:300px;z-index:71}',
      '.board-menu::before{content:"";position:absolute;inset:0;z-index:-1;border-radius:inherit;background:var(--dsw-specific-menu,var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-layer-1)));-webkit-backdrop-filter:var(--dsw-menu-backdrop-filter,blur(14px) saturate(1.2));backdrop-filter:var(--dsw-menu-backdrop-filter,blur(14px) saturate(1.2));pointer-events:none}',
      '.board-menu-scroll{flex:1;min-height:0;overflow:auto;overscroll-behavior:contain;display:flex;flex-direction:column}',
      '.board-menu-item{display:flex;align-items:center;gap:8px;padding:4px 8px;border:none;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-weight:500;text-align:left;border-radius:var(--dsw-radius-sm,6px);cursor:pointer;white-space:nowrap;overflow:hidden}',
      '.board-menu-chevron{margin-left:auto;opacity:.6;flex:none;display:inline-flex}',
      '.board-menu-icon{display:inline-flex;flex:none}',
      '.board-menu-label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis}',
      '.board-menu-item:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}',
      '.board-menu-item-active{color:var(--dsw-alias-state-warn-primary,var(--dsw-alias-brand-primary))}',
      '.board-menu-danger,.board-menu-danger .board-menu-label{color:var(--dsw-alias-state-error-primary)}',
      '.board-menu-disabled{opacity:.38;cursor:default}',
      '.board-menu-sep{height:1px;margin:3px 6px;background:var(--dsw-alias-hairline,var(--dsw-alias-border-l1))}',
      /* ---- immersive conversation seat (issue #8 round 3) ---- */
      /* The seat itself carries `data-conversation-composer-overlay` (the
         host's own opt-in, what TrajectoryView rides): the host CSS flips the
         view area to `flex: 1 1 0; min-height: 0; overflow: hidden` and the
         composer seat to an overlay. What the host does NOT do is hide the
         composer — that is ours, and it is a single structural rule patterned
         after dsh-context's `.lc-root` rule: while a Git view owns the
         conversation ring, the composer seat displays none. The :not() chain
         is the SAFETY VALVE and its attribute names are verified against the
         host sources (ui-approval ApprovalPanel `data-approval-key`,
         ui-user-questions QuestionComposer `data-question-key`, PlanReviewPanel
         `data-plan-review-key`): a blocking interaction riding the seat must
         stay reachable even though the plain input card is hidden, or a user
         sitting in the Git view could never approve anything. */
      '[data-conversation-scroll]:has(.board-conversation-seat[data-immersive="1"]) > [data-composer-seat]:not(:has([data-approval-key],[data-question-key],[data-plan-review-key])){display:none}',
      /* The transcript-width drag strips live in the shared conversation body
         (siblings of the scroller in the current skeleton), full-height and
         z-index 8: over a full-bleed Git pane they glow and drag straight
         through it. Reach them from the content root by DESCENT, not by a
         sibling combinator: alpha.3's `conversation.hero.frame` slot may wrap
         the scroller in a `[data-slot-children]` layer, and then the handle is
         no longer a sibling of `[data-conversation-scroll]`. */
      '[data-conversation-content]:has(.board-conversation-seat[data-immersive="1"]) [data-width-handle]{display:none}',
      /* ---- native preview tab (external diff preview) ---- */
      /* The body mounts straight into the right-sidebar pane: full height,
         internal scrolling in the body region, a one-line header for the
         subject/path. Same tokens as the rest of the panel — no hard-coded
         surfaces. */
      '.board-preview-root{position:relative;height:100%;display:flex;flex-direction:column;min-height:0;background:var(--dsw-alias-bg-base);--dsw-radius-xs:4px;--dsw-radius-sm:6px;--dsw-radius-md:6px;--dsw-radius-lg:8px;--dsw-radius-panel:12px;--board-font-ui:var(--dsw-font-family,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei","Helvetica Neue",Helvetica,Arial,sans-serif);font-family:var(--board-font-ui)}',
      '.board-preview-head{flex:none;padding:8px 12px;border-bottom:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l1));font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.board-preview-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.board-preview-body{flex:1;min-height:0;overflow:auto;padding:8px 12px;display:flex;flex-direction:column}',
      '.board-preview-body .board-diff-host,.board-preview-body .board-diff{flex:1;min-height:0}',
      '.board-preview-actions{display:flex;align-items:center;gap:4px;flex:none}',
      '.board-preview-btn{display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:none;border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}',
      '.board-preview-btn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      /* LineDiff (v0.14.3): the review view's anatomy on its own tokens —
         every rule below mirrors FileDiff.module.css / ReviewTab.module.css
         line for line (class board-lf- stands in for their css modules), so the
         official theme and reading habits carry over. */
      '.board-lf-root{--diff-empty-fill:color-mix(in srgb,var(--dsw-alias-interactive-bg-hover) 50%,transparent);display:flex;flex-direction:column;box-sizing:border-box;width:100%;min-height:0;color:var(--dsw-alias-label-primary)}',
      '.board-lf-header{display:flex;flex:0 0 auto;gap:6px;align-items:center;box-sizing:border-box;min-height:38px;padding:0 6px 0 8px;border-bottom:0.5px solid var(--dsw-alias-border-l3)}',
      '.board-lf-status{display:flex;gap:12px;align-items:center;margin:0;padding:16px;font-size:13px;color:var(--dsw-alias-label-secondary)}',
      '.board-preview-boundary{display:flex;align-items:center;justify-content:center;margin:0;padding:24px 16px;font-size:13px;color:var(--dsw-alias-label-secondary);text-align:center}',
      '.board-lf-body{display:flex;flex:1 1 auto;flex-direction:column;min-height:0;overflow:auto;padding:8px 0 16px;font:var(--dsw-font-markdown-code-block,var(--dsw-font-mono,var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace)))}',
      '.board-lf-columns{display:grid;flex:1 1 auto;grid-template-columns:minmax(0,1fr) minmax(0,1fr);min-height:0}',
      '.board-lf-column{display:grid;grid-template-columns:minmax(max-content,100%);align-content:start;min-width:0;overflow-x:scroll;overscroll-behavior:none}',
      '.board-lf-body[data-review-view=unified]:not([data-review-wrap]){display:grid;grid-template-columns:minmax(max-content,100%);align-content:start}',
      '.board-lf-column + .board-lf-column{border-left:0.5px solid var(--dsw-alias-border-l3)}',
      '.board-lf-sideLine{display:grid;grid-template-columns:3.5em max-content;box-sizing:border-box;min-width:100%;width:max-content;min-height:22px;line-height:22px;white-space:pre}',
      '.board-lf-note{margin:0;padding:4px 16px 8px;font:var(--dsw-font-xs-13,var(--dsw-font-markdown-code-block,var(--dsw-font-mono,var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace))));color:var(--dsw-alias-label-tertiary)}',
      '.board-lf-hunk{margin-bottom:8px}',
      '.board-lf-hunkHeader{padding:4px 16px;color:var(--dsw-alias-label-tertiary);white-space:pre}',
      '.board-lf-line{display:grid;grid-template-columns:3.5em 3.5em 1.2em minmax(0,1fr);box-sizing:border-box;min-height:22px;line-height:22px;white-space:pre}',
      '.board-lf-splitLine{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);min-height:22px;line-height:22px;white-space:pre}',
      '.board-lf-cell{display:grid;grid-template-columns:3.5em minmax(0,1fr);box-sizing:border-box;min-width:0}',
      '.board-lf-cell + .board-lf-cell{border-left:0.5px solid var(--dsw-alias-border-l3)}',
      '.board-lf-number{padding-right:8px;color:var(--dsw-alias-label-tertiary);text-align:right;user-select:none}',
      '.board-lf-sign{text-align:center;user-select:none}',
      '.board-lf-text{padding-right:16px}',
      '.board-lf-body[data-review-wrap] .board-lf-line,.board-lf-body[data-review-wrap] .board-lf-splitLine{white-space:pre-wrap}',
      '.board-lf-body[data-review-wrap] .board-lf-text{overflow-wrap:anywhere}',
      '.board-lf-add{--diff-gutter-fill:var(--dsw-alias-file-diff-added-gutter);--diff-marker:var(--dsw-alias-file-diff-added-marker);background:var(--dsw-alias-file-diff-added-bg)}',
      '.board-lf-del{--diff-gutter-fill:var(--dsw-alias-file-diff-deleted-gutter);--diff-marker:var(--dsw-alias-file-diff-deleted-marker);background:var(--dsw-alias-file-diff-deleted-bg)}',
      '.board-lf-add .board-lf-number,.board-lf-del .board-lf-number{background:var(--diff-gutter-fill);color:var(--diff-marker)}',
      '.board-lf-add .board-lf-number:first-child,.board-lf-del .board-lf-number:first-child{box-shadow:inset 3px 0 0 var(--diff-marker)}',
      '.board-lf-add .board-lf-sign,.board-lf-del .board-lf-sign{color:var(--diff-marker)}',
      '.board-lf-context .board-lf-text{color:var(--dsw-alias-label-secondary)}',
      '.board-lf-empty{background:var(--diff-empty-fill)}',
      /* header pieces from ReviewTab.module.css */
      '.board-lf-selector{flex:0 1 auto;min-width:0}',
      '.board-lf-selectorStatic{flex:0 1 auto;min-width:0;overflow:hidden;font-size:12px;text-overflow:ellipsis;white-space:nowrap;font-weight:600}',
      '.board-lf-selectorFallback{max-width:60%;padding:2px 6px;border:none;border-radius:var(--dsw-radius-sm,6px);background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-layer-1));color:inherit;font:inherit;font-size:12px}',
      '.board-lf-selectorButton{display:inline-flex;gap:4px;align-items:center;box-sizing:border-box;max-width:100%;height:28px;padding:0 6px 0 8px;border:0;border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dsw-alias-label-primary);cursor:pointer;font:inherit;font-size:12px;line-height:20px}',
      '.board-lf-selectorButton:hover,.board-lf-selectorButton[aria-expanded=true]{background:var(--dsw-alias-interactive-bg-hover)}',
      '.board-lf-selectorButton svg{display:block;flex:none}',
      '.board-lf-item{display:flex;gap:12px;align-items:center;justify-content:space-between;min-width:0}',
      '.board-lf-itemPath{min-width:0;overflow:hidden;line-height:20px;text-overflow:ellipsis;white-space:nowrap}',
      '.board-lf-itemCounts{display:inline-flex;flex:none;gap:6px;align-items:center;font-family:var(--dsw-font-mono,var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace));font-variant-numeric:tabular-nums;font-size:calc(12px + var(--dsh-code-font-delta, 0px));line-height:20px;color:var(--dsw-alias-label-tertiary)}',
      '.board-lf-counts{display:inline-flex;flex:none;gap:6px;align-items:center;font-family:var(--dsw-font-mono,var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace));font-variant-numeric:tabular-nums;font-size:calc(12px + var(--dsh-code-font-delta, 0px));line-height:20px;color:var(--dsw-alias-label-tertiary);min-width:0;margin-right:auto}',
      '.board-lf-added{color:var(--dsw-alias-state-success-primary)}',
      '.board-lf-deleted{color:var(--dsw-alias-state-error-primary)}',
      '.board-lf-label{color:var(--dsw-alias-label-tertiary)}',
      '.board-lf-tools{display:inline-flex;flex:none;gap:2px;align-items:center;margin-left:auto}',
      '.board-lf-tool{display:inline-flex;flex:none;align-items:center;justify-content:center;width:28px;height:28px;padding:6px;border:0;border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}',
      '.board-lf-tool svg{width:15px;height:15px}',
      '.board-lf-tool:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}',
      '.board-lf-tool[aria-pressed=true] .board-lf-compareIcon{transform:rotate(90deg)}',
      /* ---- composer git status pill (input-bar, issue: status beside the
         tool row). Colors follow the host's own state language: warn for
         uncommitted changes, business(blue) for pulls, success(green) for
         pushes — the same three tones the panel and DSH toasts use. ---- */
      '[data-dsh-git-plus-row]{flex-wrap:nowrap!important;column-gap:8px!important}',
      '[data-dsh-git-plus-row] > :not([data-dsh-git-plus-tools]):not([data-dsh-git-plus-slot]){flex-shrink:0}',
      '[data-dsh-git-plus-tools]{min-width:0;flex:1 1 auto}',
      '[data-dsh-git-plus-tools] > :not([data-dsh-git-plus-slot]):not(.board-cs-root){flex-shrink:0!important}',
      '[data-dsh-git-plus-slot]{min-width:0;flex:0 1 auto;max-width:100%}',
      '.board-cs-root{position:relative;display:inline-flex;align-items:center;gap:2px;height:28px;min-width:0;flex:0 1 auto;max-width:var(--board-cs-max-w,100%);--dsw-radius-xs:4px;--dsw-radius-sm:6px;--dsw-radius-md:6px;--dsw-radius-lg:8px;--dsw-radius-panel:12px;--board-font-ui:var(--dsw-font-family,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei","Helvetica Neue",Helvetica,Arial,sans-serif);font-family:var(--board-font-ui)}',
      '.board-cs-context{display:inline-flex;align-items:center;height:28px;min-width:0;max-width:100%;overflow:hidden;background:transparent}',
      '.board-cs-segment{display:inline-flex;align-items:center;gap:3px;height:28px;min-width:0;padding:0 4px;border:none;border-radius:var(--dsw-radius-xs,4px);background:transparent;color:var(--dsw-alias-label-secondary);font-family:inherit;font-size:var(--dsh-content-font-size-secondary,13px);line-height:20px;white-space:nowrap;cursor:pointer}',
      '.board-cs-segment:hover:not(:disabled),.board-cs-segment[data-open="true"]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.board-cs-segment:disabled{cursor:default;opacity:1}',
      '.board-cs-segment svg{flex:none}',
      '.board-cs-segment .board-cs-name{max-width:var(--board-cs-repo-max,120px)}',
      '.board-cs-chevron{display:none;flex:none}',
      '.board-cs-branch-chevron{display:inline-flex;align-items:center;flex:none}',
      '.board-cs-root[data-density="wide"] .board-cs-chevron{display:inline-flex}',
      '.board-cs-repo-name,.board-cs-branch-name{display:inline-flex;align-items:center;min-width:0;overflow:hidden}',
      '.board-cs-branch-name .board-cs-name{max-width:var(--board-cs-branch-max,104px)}',
      '.board-cs-divider{display:none}',
      '.board-cs-root[data-density="narrow"] .board-cs-repo-name{display:none}',
      '.board-cs-root[data-density="compact"] .board-cs-repo-name,.board-cs-root[data-density="compact"] .board-cs-branch,.board-cs-root[data-density="compact"] .board-cs-branch-name,.board-cs-root[data-density="compact"] .board-cs-branch-chevron{display:none}',
      '.board-cs-root[data-density="narrow"] .board-cs-segment{padding:0 3px;gap:3px}',
      '.board-cs-root[data-density="compact"] .board-cs-segment{padding:0 3px;gap:2px;flex:none}',
      '.board-cs-root[data-density="compact"] .board-cs-stats{padding:0 2px;gap:2px}',
      '.board-cs-root[data-tight="true"] .board-cs-count{display:none}',
      '.board-cs-tabs{display:flex;align-items:center;gap:4px;padding:0 0 6px;margin-bottom:4px;border-bottom:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l1,rgba(128,128,128,.18)))}',
      '.board-cs-tab{flex:1;display:inline-flex;align-items:center;justify-content:center;gap:4px;height:24px;padding:0 8px;border:none;border-radius:var(--dsw-radius-xs,4px);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;cursor:pointer;white-space:nowrap}',
      '.board-cs-tab:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.board-cs-tab[data-active="true"]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);font-weight:500}',
      '.board-cs-root:not([data-density="wide"]) .board-cs-unit{display:none}',
      '.board-cs-init{gap:4px}',
      '.board-cs-init-btn{display:inline-flex;align-items:center;gap:4px;height:24px;padding:0 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;font-weight:500;white-space:nowrap;cursor:pointer;transition:background .12s ease,color .12s ease,border-color .12s ease}',
      '.board-cs-init-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l3,var(--dsw-alias-border-l2))}',
      '.board-cs-init-btn:disabled{opacity:.5;cursor:default}',
      '.board-cs-pill{display:inline-flex;align-items:center;gap:5px;height:28px;padding:0 8px;border:none;border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dsw-alias-label-secondary);font-family:inherit;font-size:var(--dsh-content-font-size-secondary,13px);line-height:20px;white-space:nowrap;cursor:pointer}',
      '.board-cs-pill:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.board-cs-pill:disabled{cursor:default}',
      '.board-cs-name{overflow:hidden;text-overflow:ellipsis;max-width:260px;white-space:nowrap;display:inline-block;vertical-align:bottom}',
      '.board-cs-mrun{display:inline-flex;text-overflow:clip;-webkit-mask-image:linear-gradient(90deg,#000 0,#000 calc(100% - 14px),transparent);mask-image:linear-gradient(90deg,#000 0,#000 calc(100% - 14px),transparent)}',
      '.board-cs-mrun .board-cs-run{display:inline-flex;flex:none;will-change:transform}',
      '.board-cs-mrun .board-cs-chunk{flex:none;white-space:nowrap;padding-right:28px}',
      '.board-cs-mrun:hover .board-cs-run{animation:board-cs-marquee var(--board-cs-marquee-dur,10s) linear infinite}',
      '@keyframes board-cs-marquee{from{transform:translateX(0)}to{transform:translateX(-50%)}}',
      '.board-cs-pill svg{flex:none}',
      '.board-cs-badge{display:inline-flex;align-items:center;font-size:12px;line-height:20px;font-variant-numeric:tabular-nums;white-space:nowrap;padding:0 3px;font-weight:500}',
      '.board-cs-changes{color:var(--dsw-alias-state-warn-primary)}',
      '.board-cs-behind{color:var(--dsw-alias-state-business-primary)}',
      '.board-cs-ahead{color:var(--dsw-alias-state-success-primary)}',
      '.board-cs-stats{display:inline-flex;align-items:center;gap:3px;height:28px;padding:0 3px;margin:0;border:none;border-radius:var(--dsw-radius-xs,4px);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;flex:none;white-space:nowrap;cursor:pointer}',
      '.board-cs-stats:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}',
      '.board-cs-stats:disabled{cursor:default}',
      '.board-cs-dot{flex:none;width:6px;height:6px;border-radius:999px;corner-shape:round;background:var(--dsw-alias-state-warn-primary,var(--dsw-alias-brand-primary))}',
      '.board-cs-count{font-size:12px;line-height:20px;font-variant-numeric:tabular-nums;font-weight:500;color:var(--dsw-alias-label-secondary)}',
      '.board-cs-unit{font-size:12px;line-height:20px;font-weight:400;color:var(--dsw-alias-label-tertiary);white-space:nowrap}',
      /* v0.19.12: file-level add/del split rides INSIDE the ± chip at one
         step down (11px) so the two +/− groups read as two levels — small
         green/red = FILES, full-size green/red = LINES. */
      '.board-cs-split{font-size:11px;line-height:20px;font-variant-numeric:tabular-nums;margin-left:2px}',
      '.board-cs-add{color:var(--dsw-alias-state-success-primary)}',
      '.board-cs-del{color:var(--dsw-alias-state-error-primary)}',
      '.board-cs-lines{display:inline-flex;align-items:center;gap:2px;margin-left:5px}',
      '.board-cs-error{display:inline-flex;align-items:center;color:var(--dsw-alias-state-error-primary);font-size:12px;padding:0 3px;cursor:help}',
      // .board-cs-menu opens upward (the composer sits at the bottom of the UI). The surface
      // carries no backdrop-filter of its own: the data-cordis-panel attribute opts the popover
      // into dsh-any-background's input-surface channel (--dsw-specific-menu remapped to
      // var(--dsh-any-op-menu-cordis) on body — see the .board-selection-bar note:
      // leading with the op var keeps the fill valid even when the plugin's
      // surface sampling misses and that remap would otherwise IVCT to transparent).
      // --dsh-any-op-menu-cordis at the input opacity tier, plus its input blur rule), so fill
      // opacity and frost follow the composer card exactly. Without that plugin the
      // theme-owned menu material applies. The static fallback on the rule below lives
      // on the menu surface only: re-declaring --dsw-alias-bg-layer-* here would inherit
      // into the search field and pin it back to an opaque surface (the v0.27.1 white
      // field bug). Dark themes get the matching fallback right after it, or the menu
      // renders white under light text (issue #15).
      '.board-cs-menu{position:absolute;bottom:calc(100% + 6px);left:0;z-index:60;min-width:220px;max-width:320px;max-height:320px;overflow:auto;padding:6px;border-radius:var(--dsw-radius-lg,8px);background-color:var(--dsh-any-op-menu-cordis,var(--dsw-static-neutral-bluish-00,#fff));box-shadow:var(--dsw-elevation-prominent,var(--dsw-elevation-dimmed,0 8px 24px rgba(0,0,0,.2)));color:var(--dsw-alias-label-secondary);font-size:12px;line-height:20px}',
      'body[data-ds-dark-theme] .board-cs-menu{background-color:var(--dsh-any-op-menu-cordis,var(--dsw-static-neutral-bluish-850,#2c2c2e))}',
      '.board-cs-item{display:flex;align-items:center;gap:8px;width:100%;padding:5px 10px;border:none;border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dsw-alias-label-primary);font-family:inherit;font-size:13px;line-height:20px;cursor:pointer;text-align:left}',
      '.board-cs-item:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}',
      '.board-cs-item:disabled{opacity:.5;cursor:default}',
      '.board-cs-item[data-current=true]{color:var(--dsw-alias-brand-primary)}',
      '.board-cs-item svg{flex:none}',
      '.board-cs-item-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.board-cs-item-main{display:flex;flex-direction:column;min-width:0;flex:1}',
      '.board-cs-item-sub{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-tertiary);font-size:10px;line-height:12px}',
      '.board-cs-item-note{color:var(--dsw-alias-label-tertiary);font-size:11px;flex:none}',
      '.board-cs-item-counts{display:inline-flex;gap:5px;margin-left:auto;flex:none;font-variant-numeric:tabular-nums;font-size:11px}',
      '.board-cs-static{color:var(--dsw-alias-label-tertiary);cursor:default}',
      /* ---- ModelRoutePicker (issue #19) ---- */
      '.board-mrp-root{position:relative;display:inline-flex;flex:none;min-width:0}',
      '.board-mrp-trigger{display:inline-flex;align-items:center;gap:4px;min-width:0;max-width:220px;font-size:11px;line-height:16px}',
      '.board-mrp-trigger[data-open=true]{color:var(--dsw-alias-brand-primary)}',
      '.board-mrp-badge{flex:none;display:inline-block;max-width:84px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;vertical-align:middle;padding:0 6px;border-radius:999px;corner-shape:round;font-size:10px;line-height:15px;font-weight:500;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary)}',
      '.board-mrp-badge[data-tone=info]{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary)) 12%,transparent);color:var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary))}',
      '.board-mrp-badge[data-tone=success]{background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 12%,transparent);color:var(--dsw-alias-state-success-primary)}',
      '.board-mrp-badge[data-tone=warning]{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,var(--dsw-alias-brand-primary)) 12%,transparent);color:var(--dsw-alias-state-warn-primary,var(--dsw-alias-brand-primary))}',
      '.board-mrp-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.board-mrp-effort{flex:none;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-tertiary);font-size:10px}',
      '.board-mrp-menu{max-width:300px}',
      '.board-mrp-row .board-cs-item-name{display:none}',
      '.board-mrp-row-label{flex:none}',
      '.board-mrp-row-value{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;margin-left:auto;color:var(--dsw-alias-label-tertiary)}',
      '.board-mrp-row-arrow{flex:none;display:inline-flex;color:var(--dsw-alias-label-tertiary)}',
      '.board-mrp-back{color:var(--dsw-alias-label-tertiary)}',
      '.board-mrp-group{padding:6px 10px 2px;color:var(--dsw-alias-label-tertiary);font-size:10px;line-height:14px}',
      '.board-mrp-empty{padding:10px;color:var(--dsw-alias-label-tertiary);font-size:12px}',
      '.board-mrp-error{padding:6px 10px;margin-bottom:2px;border-radius:var(--dsw-radius-sm,6px);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,var(--dsw-alias-bg-base));border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary) 30%,var(--dsw-alias-border-l1));color:var(--dsw-alias-state-error-primary);font-size:11px;line-height:16px;word-break:break-word}',
      /* ---- worktrees view (v0.22.0) ---- */
      '.board-body-worktrees{flex-direction:column;min-width:0}',
      '.board-wt{display:flex;flex-direction:column;flex:1;min-height:0;min-width:0}',
      '.board-wt-head{flex:none;display:flex;align-items:center;gap:5px;padding:4px 8px;min-height:30px;box-sizing:border-box;background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 24%,transparent)}',
      '.board-wt-title{font-weight:600;color:var(--dsw-alias-label-primary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.board-wt-count{flex:none;min-width:16px;padding:0 5px;border-radius:999px;corner-shape:round;background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary);font-size:10px;line-height:16px;text-align:center;font-variant-numeric:tabular-nums}',
      '.board-wt-head .board-icon-btn{flex:none}',
      '.board-wt-scroll{flex:1;min-height:0;overflow:auto;scrollbar-width:thin;padding:6px;display:flex;flex-direction:column;gap:4px}',
      '.board-wt-scroll>*{flex:0 0 auto}',
      '.board-wt-row{display:flex;align-items:flex-start;gap:4px;flex-wrap:wrap;padding:7px 8px;min-width:0;border:1px solid transparent;border-radius:var(--dsw-radius-md,6px);background:var(--dsw-alias-bg-layer-1)}',
      '.board-wt-row:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.board-wt-row-current{border-color:var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary));background:var(--dsw-alias-bg-layer-2)}',
      '.board-wt-row-selected{background:color-mix(in srgb,var(--dsw-alias-brand-primary) 10%,transparent);border-color:var(--dsw-alias-brand-primary)}',
      '.board-wt-row-current:hover{background:var(--dsw-alias-bg-layer-3,var(--dsw-alias-bg-layer-2))}',
      '.board-wt-row-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}',
      '.board-wt-top{display:flex;align-items:center;gap:5px;min-width:0}',
      '.board-wt-top svg{flex:none;color:var(--dsw-alias-label-secondary)}',
      '.board-wt-branch{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-primary);font-weight:600}',
      '.board-wt-badges{display:inline-flex;flex-wrap:wrap;gap:3px;flex:none;margin-left:2px}',
      '.board-wt-badge{display:inline-flex;align-items:center;padding:0 5px;border-radius:999px;corner-shape:round;font-size:10px;line-height:15px;font-weight:500;white-space:nowrap}',
      '.board-wt-badge-current{background:var(--dsw-alias-state-success-primary);color:var(--dsw-alias-label-primary-inverted,#fff)}',
      '.board-wt-badge-primary{background:var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary));color:var(--dsw-alias-label-primary-inverted,#fff)}',
      '.board-wt-badge-locked{background:var(--dsw-alias-state-warn-primary);color:var(--dsw-alias-label-primary-inverted,#fff)}',
      '.board-wt-badge-prunable{background:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-label-primary-inverted,#fff)}',
      '.board-wt-path{color:var(--dsw-alias-label-secondary);font-size:11px;line-height:15px;word-break:break-all}',
      '.board-wt-meta{display:flex;align-items:center;gap:6px;min-width:0;color:var(--dsw-alias-label-tertiary);font-size:10px;line-height:14px}',
      '.board-wt-hash{flex:none;letter-spacing:.02em}',
      '.board-wt-reason{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.board-wt-row-actions{flex:none;display:flex;align-items:center;gap:1px;margin-left:auto;opacity:.7}',
      '.board-wt-row:hover .board-wt-row-actions,.board-wt-row-current .board-wt-row-actions{opacity:1}',
      '.board-wt-dialog{width:460px;max-width:calc(100% - 24px)}',
      '.board-wt-field{display:flex;flex-direction:column;gap:4px;min-width:0;margin-bottom:10px}',
      '.board-wt-label{color:var(--dsw-alias-label-secondary);font-size:12px;font-weight:500}',
      '.board-wt-error{padding:6px 8px;margin-bottom:8px;border-radius:var(--dsw-radius-sm,6px);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,var(--dsw-alias-bg-base));border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary) 30%,var(--dsw-alias-border-l1));color:var(--dsw-alias-state-error-primary);font-size:11px;line-height:16px;word-break:break-word}',
      /* ---- icon tooltip ---- */
      /* A body child, not a panel child: the bottom workbench declares
         `contain: layout style`, so a fixed element inside it would take the
         panel box as its containing block and land off-screen (invariant 13).
         Styled from the same menu tokens so it reads as part of the product. */
      '.board-tip{position:fixed;z-index:9999;display:none;box-sizing:border-box;max-width:280px;padding:5px 8px;border-radius:var(--dsw-radius-sm,6px);background:var(--dsw-specific-menu,var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-layer-1)));color:var(--dsw-alias-label-primary);box-shadow:var(--dsw-elevation-prominent,0 8px 22px rgba(0,0,0,.32));font-family:var(--dsw-font-family,system-ui,sans-serif);font-size:calc(11px + var(--dsh-content-font-delta-secondary,0px));font-weight:500;line-height:1.45;text-align:left;white-space:normal;overflow-wrap:anywhere;pointer-events:none}',
      '.board-tip[data-show="true"]{display:block}',
      /* ---- dsh-git-board: operation bar, pull dialog, conflict editor ---- */
      '.dsp-opbar{display:flex;align-items:center;flex-wrap:wrap;gap:6px;padding:5px 8px;flex:none;border-bottom:1px solid var(--dsw-alias-border-l2);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,var(--dsw-alias-brand-primary)) 10%,transparent)}',
      '.dsp-opbar-text{flex:1 1 160px;min-width:0;color:var(--dsw-alias-label-primary);font-weight:500;line-height:1.45}',
      '.dsp-cx-inline{flex:1;min-width:0;min-height:0;display:flex;flex-direction:column;overflow:hidden;background:transparent;color:var(--dsw-alias-label-primary)}',
      '.dsp-cx-head{display:flex;align-items:center;gap:8px;padding:6px 10px;flex:none;border-bottom:1px solid var(--dsw-alias-border-l2);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 55%,transparent)}',
      '.dsp-cx-headtext{flex:1;min-width:0;display:flex;align-items:center;gap:6px;font-weight:400}',
      '.dsp-cx-path{font-family:var(--dsw-font-mono,var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace));font-size:12px;font-weight:500;color:var(--dsw-alias-label-primary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.dsp-cx-badge{flex:none;padding:1px 7px;border-radius:999px;corner-shape:round;font-size:11px;font-weight:500;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-interactive-bg-hover)}',
      '.dsp-cx-tools{display:flex;align-items:center;flex-wrap:wrap;gap:5px;padding:5px 10px;flex:none;border-bottom:1px solid var(--dsw-alias-border-l2);background:transparent}',
      '.dsp-cx-tools-spacer{flex:1;min-width:4px}',
      '.dsp-cx-ai-btn{border-color:var(--dsw-alias-border-l2);background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);font-weight:500}',
      '.dsp-cx-ai-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover))}',
      '.dsp-cx-ai-btn.board-btn-primary{color:var(--dsw-alias-label-primary-inverted,#fff);background:var(--dsw-alias-brand-primary);border-color:transparent}',
      '.dsp-cx-chat-btn{display:inline-flex;align-items:center;gap:4px}',
      '.dsp-cx-regions{flex:1;min-height:0;overflow:auto;display:flex;flex-direction:column;gap:8px;padding:8px 10px;font-weight:400}',
      '.dsp-cx-auto{margin:0;padding:4px 8px;max-height:96px;overflow:auto;border-left:2px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-tertiary);font-family:var(--dsw-font-mono,var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace));font-size:11px;line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere;font-weight:400}',
      '.dsp-cx-block{border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm,6px);overflow:hidden;display:flex;flex-direction:column;min-width:0;background:var(--dsw-alias-bg-layer-1)}',
      '.dsp-cx-block[data-cx-choice="ours"],.dsp-cx-block[data-cx-choice="theirs"],.dsp-cx-block[data-cx-choice="both-ot"],.dsp-cx-block[data-cx-choice="both-to"],.dsp-cx-block[data-cx-choice="ai"]{border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 50%,var(--dsw-alias-border-l2))}',
      '.dsp-cx-block-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding:6px 8px;border-bottom:1px solid var(--dsw-alias-border-l2);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 55%,transparent);font-size:12px}',
      '.dsp-cx-block-meta{display:inline-flex;align-items:center;gap:6px}',
      '.dsp-cx-block-meta strong{font-weight:500;color:var(--dsw-alias-label-primary)}',
      '.dsp-cx-choice-status{padding:1px 7px;border-radius:999px;corner-shape:round;font-size:11px;font-weight:500;color:var(--dsw-alias-label-tertiary);background:var(--dsw-alias-interactive-bg-hover)}',
      '.dsp-cx-choice-status[data-picked="true"]{color:var(--dsw-alias-state-success-primary);background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 12%,transparent)}',
      '.dsp-cx-choices{display:flex;align-items:center;flex-wrap:wrap;gap:4px}',
      '.dsp-cx-opt{height:22px;padding:0 7px;font-size:11px}',
      '.dsp-cx-panes{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));min-width:0}',
      '.board-root-narrow .dsp-cx-panes{grid-template-columns:minmax(0,1fr)}',
      '.dsp-cx-pane{display:flex;flex-direction:column;min-width:0}',
      '.dsp-cx-pane + .dsp-cx-pane{border-left:1px solid var(--dsw-alias-border-l2)}',
      '.board-root-narrow .dsp-cx-pane + .dsp-cx-pane{border-left:none;border-top:1px solid var(--dsw-alias-border-l2)}',
      '.dsp-cx-pane[data-side="ours"]{background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 6%,transparent);box-shadow:inset 2px 0 0 var(--dsw-alias-state-success-primary)}',
      '.dsp-cx-pane[data-side="theirs"]{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary)) 6%,transparent);box-shadow:inset 2px 0 0 var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary))}',
      '.dsp-cx-pane[data-selected="true"]{background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 12%,transparent)}',
      '.dsp-cx-pane-label{display:flex;align-items:baseline;justify-content:space-between;gap:4px;padding:3px 8px;border-bottom:1px solid var(--dsw-alias-border-l2);font-size:11px;font-weight:500;color:var(--dsw-alias-label-secondary)}',
      '.dsp-cx-pane-label small{font-family:var(--dsw-font-mono,var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace));font-size:10px;font-weight:400;color:var(--dsw-alias-label-tertiary)}',
      '.dsp-cx-pane pre{margin:0;padding:6px 8px;max-height:180px;overflow:auto;font-family:var(--dsw-font-mono,var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace));font-size:11.5px;line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere;font-weight:400}',
      '.dsp-cx-base-fold{border-top:1px solid var(--dsw-alias-border-l2);font-size:11px;color:var(--dsw-alias-label-tertiary)}',
      '.dsp-cx-base-fold summary{padding:3px 8px;cursor:pointer;user-select:none}',
      '.dsp-cx-base-fold pre{margin:0;padding:5px 8px;max-height:120px;overflow:auto;border-top:1px solid var(--dsw-alias-border-l2);font-family:var(--dsw-font-mono,var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace));font-size:11px;line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere;color:var(--dsw-alias-label-secondary)}',
      '.dsp-cx-ai-preview{border-top:1px solid var(--dsw-alias-border-l2);background:color-mix(in srgb,var(--dsw-alias-brand-primary) 5%,transparent)}',
      '.dsp-cx-ai-preview-label{padding:3px 8px;border-bottom:1px solid var(--dsw-alias-border-l2);font-size:11px;font-weight:500;color:var(--dsw-alias-label-primary)}',
      '.dsp-cx-ai-preview pre{margin:0;padding:6px 8px;max-height:160px;overflow:auto;font-family:var(--dsw-font-mono,var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace));font-size:11.5px;line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere;font-weight:400}',
      '.dsp-cx-manualwrap{flex:1;min-height:0;display:flex;flex-direction:column;gap:6px;padding:8px 10px}',
      '.dsp-cx-manual{flex:1;min-height:140px;width:100%;box-sizing:border-box;resize:none;padding:8px 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm,6px);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-family:var(--dsw-font-mono,var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace));font-size:12px;line-height:1.5;font-weight:400;outline:none}',
      '.dsp-cx-manual:focus{border-color:var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary))}',
      '.dsp-cx-manual-hint{font-size:11px;color:var(--dsw-alias-label-tertiary);line-height:1.45}',
      '.dsp-cx-warn{color:var(--dsw-alias-state-warn-primary,var(--dsw-alias-brand-primary))}',
      '.dsp-cx-center{flex:1;min-height:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;padding:16px;color:var(--dsw-alias-label-secondary);text-align:center;font-weight:400}',
      '.dsp-cx-notice{padding:10px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm,6px);color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.6}',
      '.dsp-cx-error{margin:6px 10px 0;padding:6px 10px;flex:none;border-radius:var(--dsw-radius-sm,6px);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 12%,transparent);color:var(--dsw-alias-state-error-primary);font-size:12px;line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere;font-weight:400}',
      '.dsp-cx-foot{display:flex;align-items:center;flex-wrap:wrap;gap:8px;padding:6px 10px;flex:none;border-top:1px solid var(--dsw-alias-border-l2);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 55%,transparent)}',
      '.dsp-cx-status{flex:1 1 140px;min-width:0;font-size:11px;line-height:1.45;color:var(--dsw-alias-label-secondary);font-weight:400}',
      '.dsp-cx-foot-actions{display:flex;align-items:center;gap:6px;margin-left:auto}',
      /* ---- layout refresh: calmer typography, grouped toolbar, softer surfaces ---- */
      /* Every selector that already existed above was merged into its original
         rule (one definition per selector, no override stack). Only selectors
         introduced by the refresh remain in this block. */
      '.board-root button,.board-root input,.board-root textarea,.board-root select{font-family:inherit}',
      /* Header: the mode switch, repository swatch and branch pill read as
         one command bar; at narrow widths the mode label folds to its icon. */
      '.board-root-narrow .board-topbar{gap:4px;padding:6px 8px}',
      '.board-topbar .board-select-wrap{gap:5px}',
      '.board-topbar .board-select{height:26px;padding:2px 8px;border-color:transparent;border-radius:var(--dsw-radius-sm,6px);background:var(--dsw-alias-interactive-bg-hover);font-weight:500;transition:background .12s ease}',
      '.board-topbar .board-select:hover{background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover))}',
      '.board-topbar .board-select-repo{padding:2px 9px;background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);font-weight:600}',
      '.board-topbar .board-select-repo:hover{background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover))}',
      '.board-topbar .board-select-branch{height:26px;min-height:26px;max-width:100%;white-space:nowrap;overflow:hidden}',
      '.board-topbar .board-viewmode{gap:5px;width:auto;height:26px;padding:0 8px;border:1px solid transparent;border-radius:var(--dsw-radius-sm,6px);color:var(--dsw-alias-label-secondary);font-size:12px;font-weight:500;transition:background .12s ease,color .12s ease}',
      '.board-topbar .board-viewmode:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.board-topbar .board-viewmode-on{background:color-mix(in srgb,var(--dsw-alias-brand-primary) 10%,transparent);color:var(--dsw-alias-label-primary)}',
      '.board-topbar-all .board-viewmode{border-color:var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary)}',
      /* Action rail: one quiet neutral glyph colour; the brand tint marks the
         active choice instead of a rainbow of tool colours. */
      '.board-rail .board-rail-btn,.board-rail-row .board-rail-btn{color:var(--dsw-alias-label-tertiary);transition:background .12s ease,color .12s ease}',
      '.board-rail .board-rail-btn:hover:not(:disabled),.board-rail-row .board-rail-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.board-rail-btn.board-rail-btn-active{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-brand-primary);box-shadow:inset 0 -2px 0 color-mix(in srgb,var(--dsw-alias-brand-primary) 65%,transparent)}',
      '.board-rail .board-rail-settings,.board-rail-row .board-rail-settings{color:var(--dsw-alias-label-tertiary)}',
      /* Side panes carry only a whisper of surface so the graph stays dominant. */
      '.board-section-head:not(.board-changes-head):not(.board-section-head-static):hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.board-tree-scroll .board-row{margin:0 2px;padding:3px 6px;border-radius:var(--dsw-radius-sm,6px);font-size:12.5px}',
      /* History toolbar, desktop-client style: one row with search, sort and
         the funnel at rest. The advanced filters expand in flow underneath;
         no horizontal scroll and no floating popover covering commit rows. */
      '.board-filters .board-input{height:28px;padding:0 9px;border-radius:var(--dsw-radius-sm,6px);border:1px solid var(--dsw-alias-border-l2);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 65%,transparent);font-size:12px;transition:border-color .12s ease,background .12s ease}',
      '.board-filters .board-input:hover{border-color:color-mix(in srgb,var(--dsw-alias-label-tertiary) 40%,var(--dsw-alias-border-l2))}',
      '.board-filters .board-input:focus{background:var(--dsw-alias-bg-layer-1);border-color:var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary))}',
      '.board-filters .board-icon-btn{width:26px;height:26px}',
      '.board-filters .board-filter-toggle{position:relative;width:28px;height:28px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dsw-alias-label-secondary);transition:background .12s ease,color .12s ease,border-color .12s ease}',
      '.board-filters .board-filter-toggle:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.board-filters .board-filter-toggle-open{background:color-mix(in srgb,var(--dsw-alias-brand-primary) 12%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-brand-primary) 32%,transparent);color:var(--dsw-alias-brand-primary)}',
      '.board-filter-badge{position:absolute;top:-5px;right:-5px;display:inline-flex;align-items:center;justify-content:center;min-width:14px;height:14px;padding:0 3px;border-radius:999px;corner-shape:round;background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-label-primary-inverted,#fff);font-size:9px;font-weight:600;line-height:1;font-variant-numeric:tabular-nums}',
      '.board-filter-panel{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:8px;padding:10px;flex:none;border-bottom:1px solid var(--dsw-alias-border-l2);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 55%,transparent)}',
      '.board-filter-panel .board-filter-select{width:100%;height:30px;justify-content:space-between;padding:0 10px;font-size:12px}',
      '.board-filter-panel .board-filter-select.board-filter-on{background:color-mix(in srgb,var(--dsw-alias-brand-primary) 12%,transparent);color:var(--dsw-alias-brand-primary)}',
      '.board-filter-panel .board-filter-label{max-width:none}',
      '.board-filter-panel .board-input{height:30px;padding:0 10px;border-radius:var(--dsw-radius-sm,6px);background:var(--dsw-alias-interactive-bg-hover);font-size:12px}',
      '.board-filter-panel .board-filter-path{display:flex;width:100%;min-width:0;max-width:none}',
      '.board-root-narrow .board-filter-panel{grid-template-columns:1fr}',
      '.board-filter-on:hover{background:color-mix(in srgb,var(--dsw-alias-brand-primary) 18%,transparent);color:var(--dsw-alias-brand-primary)}',
      /* History rows: lighter author/date columns leave the subject as the
         strongest text; reference pills carry a soft kind-coloured tint. */
      /* Changes: a proper pane title with a count pill, quieter group labels,
         lighter file rows and a composer that reads as a distinct footer.
         Heights stay on the virtual list's fixed pins (group 22, folder 22,
         row 24 in the base rules / ITEM_HEIGHTS); only colour, type and
         horizontal padding change here. */
      '.board-changes-head:hover{color:var(--dsw-alias-label-primary)}',
      '.board-changes-head .board-section-toggle{gap:6px}',
      '.board-changes-head .board-icon-btn{width:26px;height:26px}',
      '.board-group-head .board-link{font-size:11px;font-weight:500;letter-spacing:0}',
      '.board-changes-list .board-row{margin:0 4px;padding:0 6px;gap:6px;border-radius:var(--dsw-radius-sm,6px);font-size:12.5px;transition:background .1s ease}',
      '.board-changes-list .board-row-label{font-weight:500}',
      '.board-btn-ai{border-color:var(--dsw-alias-border-l2);background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);font-weight:500}',
      '.board-btn-ai:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover))}',
      '.board-btn-ai:disabled{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-tertiary)}',
      /* Repository overview: a real page heading and a bounded card grid.
         Dirty and clean repositories share one wrapping row. Each card asks
         for 440px and may grow only to 500px: three fit at the 1480px page
         width (484px each), while a lone or trailing card stays a card
         instead of stretching across the row. A narrow seat still fills its
         own width because the flex item is allowed to shrink under 440px. */
      '.board-all-title{font-size:15px;font-weight:600;letter-spacing:.01em;color:var(--dsw-alias-label-primary);white-space:nowrap}',
      '.board-all-head .board-icon-btn{width:28px;height:28px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm,6px);color:var(--dsw-alias-label-secondary);transition:background .12s ease,color .12s ease}',
      '.board-all-head .board-icon-btn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.board-all-grid > .board-all-card,.board-all-grid > .board-all-clean{box-sizing:border-box;flex:1 1 440px;width:auto;min-width:0;max-width:500px}',
      '.board-all-card:hover{border-color:var(--dsw-alias-border-l3,var(--dsw-alias-border-l2))}',
      '.board-all-card-icon{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;flex:none;border-radius:var(--dsw-radius-sm,6px);background:color-mix(in srgb,var(--dsw-alias-brand-primary) 10%,transparent);color:var(--dsw-alias-brand-primary)}',
      '.board-all-card-head .board-count{display:inline-flex;align-items:center;justify-content:center;min-width:22px;height:20px;margin-left:0;padding:0 7px;border-radius:999px;corner-shape:round;background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,var(--dsw-alias-brand-primary)) 14%,transparent);color:var(--dsw-alias-state-warn-primary,var(--dsw-alias-brand-primary));font-size:11px;font-weight:600;line-height:1;opacity:1;font-variant-numeric:tabular-nums}',
      '.board-all-card-head .board-icon-btn{width:26px;height:26px}',
      '.board-all-open{display:inline-flex;align-items:center;justify-content:center;gap:5px;height:26px;padding:0 10px;flex:none;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;font-weight:500;white-space:nowrap;cursor:pointer;transition:background .12s ease,border-color .12s ease}',
      '.board-all-open:hover{background:var(--dsw-alias-brand-primary);border-color:transparent;color:var(--dsw-alias-label-primary-inverted,#fff)}',
      '.board-root-narrow .board-all-open{width:26px;padding:0}',
      '.board-root-narrow .board-all-open > span{display:none}',
      '.board-root-narrow .board-body-all{padding:10px 8px 16px}',
      '.board-root-narrow .board-all-card-head{flex-wrap:wrap;padding:8px 10px;gap:6px}',
      '.board-root-narrow .board-all-card-branch{max-width:56%}',
      '.board-all-card .board-textarea{min-height:48px}',
      '.board-all-card .board-commit-box{padding:10px 12px 12px;gap:7px}',
      '.board-all-card .board-commit-ai{gap:6px}',
      '.board-all-card .board-commit-ai-hint{font-size:11px;opacity:.85}',
      '.board-all-diff-head .board-all-diff-path{font-weight:500}',
      '.board-all-clean:hover{background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 82%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 26%,var(--dsw-alias-border-l2))}',
      '.board-all-clean > svg{flex:none;box-sizing:content-box;padding:4px;border-radius:50%;background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 13%,transparent);color:var(--dsw-alias-state-success-primary)}',
      '.board-all-clean .board-link{flex:none;margin-left:auto;font-size:12px;font-weight:500}',
      '.board-all-remove-git{color:var(--dsw-alias-label-tertiary)}',
      '.board-all-remove-git:hover{color:var(--dsw-alias-state-error-primary);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 12%,transparent)}',
      '.board-all-clean .board-all-remove-git{width:24px;height:24px;flex:none}',
      '.board-root-narrow .board-all-clean-branch{max-width:34%}',
      '.board-root-narrow .board-all-clean-note{display:none}',
      '[data-board-rewound="1"]{display:none!important}',
      '.board-rw-action{position:relative;display:inline-flex;align-items:center;--dsw-radius-xs:4px;--dsw-radius-sm:6px;--dsw-radius-md:6px;--dsw-radius-lg:8px;--dsw-radius-panel:12px;--board-font-ui:var(--dsw-font-family,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei","Helvetica Neue",Helvetica,Arial,sans-serif);font-family:var(--board-font-ui)}',
      '.board-rw-point{display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:none;border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer;transition:color .12s ease,background .12s ease}',
      '.board-rw-point:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}',
      '.board-rw-point:disabled{opacity:.5;cursor:default}',
      '.board-rw-confirm{position:absolute;right:0;top:calc(100% + 6px);z-index:40;box-sizing:border-box;width:min(260px,78vw);padding:10px;border-radius:var(--dsw-radius-md,6px);border:0.5px solid var(--dsw-alias-border-l2);background:var(--dsw-specific-menu,var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-layer-1)));color:var(--dsw-alias-label-primary);box-shadow:var(--dsw-elevation-prominent,0 8px 22px rgba(0,0,0,.32));display:flex;flex-direction:column;gap:8px;text-align:left}',
      '.board-rw-confirm-title{font-size:13px;font-weight:600;line-height:1.35}',
      '.board-rw-confirm-detail{font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary);white-space:normal}',
      '.board-rw-error{font-size:12px;line-height:1.5;color:var(--dsw-alias-state-error-primary);white-space:normal;overflow-wrap:anywhere}',
      '.board-rw-confirm-actions{display:flex;justify-content:flex-end;gap:6px}',
      '.board-rw-cancel{height:24px;padding:0 10px;border-radius:var(--dsw-radius-sm,6px);border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;font-weight:500;cursor:pointer}',
      '.board-rw-confirm-ok{height:24px;padding:0 10px;border-radius:var(--dsw-radius-sm,6px);border:1px solid transparent;background:var(--dsw-alias-button-primary-fill,var(--dsw-alias-brand-primary));color:var(--dsw-alias-label-primary-inverted,#fff);font:inherit;font-size:12px;font-weight:600;cursor:pointer}',
      '.board-rw-cancel:disabled,.board-rw-confirm-ok:disabled{opacity:.55;cursor:default}',
      '.board-cp-seg{margin-left:6px}',
      '.board-cp-scope{border-radius:var(--dsw-radius-lg,8px);background:var(--dsw-alias-bg-module-platform,var(--dsw-alias-bg-layer-2));padding:3px;gap:2px;border:0}',
      '.board-cp-compact-bar{display:flex;align-items:center;padding:4px 8px;border-bottom:1px solid var(--dsw-alias-border-l2);flex:none;min-width:0;box-sizing:border-box}',
      '.board-cp-list{flex:1;min-height:0;overflow-y:auto;overflow-x:hidden;scrollbar-width:thin;overscroll-behavior:contain;padding:6px;display:flex;flex-direction:column;gap:6px}',
      '.board-cp-list>*{flex:0 0 auto}',
      '.board-cp-item{flex:0 0 auto;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm,6px);background:var(--dsw-alias-bg-layer-1);overflow:hidden}',
      '.board-cp-head{display:flex;align-items:center;gap:6px;padding:7px 8px;cursor:pointer;font-size:12px;user-select:none}',
      '.board-cp-head:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.board-cp-turn{flex:none;font-weight:600;color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums}',
      '.board-cp-msg{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary)}',
      '.board-cp-badge{flex:none;font-size:11px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}',
      '.board-cp-body{border-top:1px solid var(--dsw-alias-border-l1);padding:6px 8px;display:flex;flex-direction:column;gap:6px;background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-layer-1))}',
      '.board-cp-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap}',
      '.board-cp-note{font-size:11.5px;color:var(--dsw-alias-label-tertiary);padding:2px 0}',
      '.board-cp-files{display:flex;flex-direction:column;gap:2px}',
      '.board-cp-file{display:flex;align-items:center;gap:6px;width:100%;text-align:left;border:none;background:transparent;padding:4px 6px;border-radius:var(--dsw-radius-sm,6px);cursor:pointer;font:inherit;font-size:12px;color:var(--dsw-alias-label-primary)}',
      '.board-cp-file:hover,.board-cp-file-active{background:var(--dsw-alias-interactive-bg-hover)}',
      '.board-cp-kind{flex:none;font-size:10.5px;font-weight:600;padding:1px 5px;border-radius:var(--dsw-radius-xs,4px);background:color-mix(in srgb,var(--dsw-alias-brand-primary) 12%,transparent);color:var(--dsw-alias-brand-primary)}',
      '.board-cp-path{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--dsw-font-mono,var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace));font-size:11.5px}',
      '.board-cp-missing{flex:none;font-size:10.5px;color:var(--dsw-alias-label-tertiary)}',
      /* Changes header: one fold arrow + sibling tabs (no repeated title). */
      '.board-changes-fold{flex:none;width:18px;justify-content:center;padding:0}',
      '.board-changes-tabs .board-seg-item{font-size:11.5px;padding:2px 8px}',
      '.board-cp-scope .board-seg-item{padding:1px 8px;font-size:11px}',
      '.board-cp-scope .board-seg-item:disabled{opacity:.45;cursor:default}',
      '.board-cp-scope .board-seg-item:disabled:hover{color:var(--dsw-alias-label-secondary)}',
      '.board-cp-toolbar{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:2px 2px 4px;flex:none}',
      '.board-cp-stat{font-size:11px;color:var(--dsw-alias-label-tertiary);white-space:nowrap;font-variant-numeric:tabular-nums}',
      '.board-cp-clear{font-size:11.5px;flex:none}',
      '.board-cp-clear:disabled{opacity:.45;cursor:default}',
      '.board-cp-clear.board-link-danger{color:var(--dsw-alias-state-error-primary)}',
      /* Non-Git workspace: "Session History" chrome replaces the Git bars. */
      '.board-standalone-bar{min-height:38px;flex:none}',
      '.board-standalone-init{display:inline-flex;align-items:center;gap:5px;white-space:nowrap;flex:none}',
      '.board-standalone-glyph{display:inline-flex;align-items:center;flex:none;color:var(--dsw-alias-label-secondary)}',
      '.board-standalone-title{font-size:12.5px;font-weight:600;color:var(--dsw-alias-label-primary);white-space:nowrap}',
      '.board-body-standalone{display:flex;flex-direction:column;flex:1;min-height:0;overflow:hidden}',
      '.board-standalone-list{flex:1;min-height:0;display:flex;flex-direction:column;overflow:hidden}',
      '.board-standalone-diff{flex:0 0 52%;min-height:160px;max-height:62%;display:flex;flex-direction:column;min-width:0;overflow:hidden;border-top:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1)}',
      '.board-cp-confirm{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:6px 8px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary) 35%,var(--dsw-alias-border-l2));border-radius:var(--dsw-radius-sm,6px);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 8%,transparent);font-size:11.5px;color:var(--dsw-alias-label-primary);flex:none}',
      '.board-cp-confirm .board-btn-danger,.board-cp-setting-confirm .board-btn-danger{background:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-label-primary-foreground,#fff)}',
      '.board-cp-confirm-text{flex:1;min-width:150px;line-height:1.45}',
      '.board-cp-file-row{display:flex;align-items:center;gap:2px;min-width:0}',
      '.board-cp-file-row .board-cp-file{flex:1 1 0;width:auto;min-width:0}',
      '.board-cp-restore{flex:none;font-size:11px;padding:2px 4px}',
      '.board-cp-restore:disabled{opacity:.45;cursor:default}',
      /* Conversation checkpoint management block in the settings card. */
      '.board-cp-settings{display:flex;flex-direction:column;gap:10px;padding:2px 0;min-width:0}',
      '.board-cp-setting-line{display:flex;align-items:center;gap:8px;min-width:0;font-size:12.5px;flex-wrap:wrap}',
      '.board-cp-setting-key{flex:none;color:var(--dsw-alias-label-secondary)}',
      '.board-cp-setting-path{flex:1 1 180px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--dsw-font-mono,var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace));font-size:11.5px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover);border-radius:var(--dsw-radius-xs,4px);padding:2px 6px}',
      '.board-cp-setting-value{color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums}',
      '.board-cp-setting-fields{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:10px}',
      '.board-cp-field{display:flex;flex-direction:column;gap:3px;min-width:0}',
      '.board-cp-field-label{font-size:12.5px;font-weight:500;color:var(--dsw-alias-label-primary)}',
      '.board-cp-field input{box-sizing:border-box;width:100%;font:inherit;font-size:12.5px}',
      '.board-cp-setting-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.board-cp-setting-confirm{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:8px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary) 35%,var(--dsw-alias-border-l2));border-radius:var(--dsw-radius-sm,6px);background:var(--dsw-alias-bg-layer-1)}',
      '.board-cp-setting-note{font-size:12px;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere}',
      '.board-cp-setting-note-ok{color:var(--dsw-alias-state-success-primary)}',
      '.board-cp-setting-note-error{color:var(--dsw-alias-state-error-primary)}',
      /* Repo-wide checkpoint timeline: consecutive turns of one session share
         a clickable conversation heading; the heading repeats when the
         timeline returns to a session after another one. */
      '.board-cp-session-group{display:flex;flex-direction:column;gap:5px;flex:0 0 auto}',
      '.board-cp-session-head{display:flex;align-items:center;gap:6px;width:100%;box-sizing:border-box;padding:4px 8px;border:none;border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;font-weight:500;text-align:left;cursor:pointer;min-width:0;flex:none}',
      '.board-cp-session-head:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.board-cp-session-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.board-cp-session-cur{flex:none;padding:0 5px;height:18px;line-height:18px;border-radius:var(--dsw-radius-xs,4px);background:var(--dsw-alias-interactive-bg-hover-accent,var(--dsw-alias-interactive-bg-hover));color:var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary));font-size:11px;font-weight:500}',
      '.board-cp-session-count{flex:none;font-size:11px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}',
    ].concat(LANE_TRACE_RULES).join('\n')

    /* ============================== plugin ============================== */

    /* The native right-sidebar seats need three names: the registration id (a
       package name is the natural value, and it is also the seat key the body
       registers under), the tab kind (unique across kinds — the shipped `git`
       kind is not ours to take), and the guide capsule that opens the tab. */
    const NATIVE_ID = 'dsh-git-board'
    const NATIVE_KIND = 'git-board'
    const NATIVE_WORKSPACE_ITEMS = (state) => state.items
    /* The conversation.view slot id (issue #8). Order 30 sits the tab after
       Chat (0) and Trajectory (10), and after dsh-context's tab (20) when both
       are installed. */
    const CONVERSATION_VIEW_ID = 'git-board'
    /* The native preview tab (external diff preview, 2026-10-08): a SECOND
       native right-sidebar type that exists only to show one diff. It carries
       no guide entry on purpose — nothing on the start page opens it; it opens
       itself when a diff verb fires with no better-sidebar to hand off to.
       Content follows the module-level store below, so every seat (the
       conversation tab, the native panel) feeds the same single preview. */
    const NATIVE_PREVIEW_ID = 'dsh-git-board-preview'
    const NATIVE_PREVIEW_KIND = 'git-board-preview'

    /* The one diff seed the native preview tab shows. set() bumps a monotonous
       counter so a re-click of the SAME file still re-fetches; subscribers get
       the barest notify and re-read .seed themselves. Memory-only: after a
       reload the tab (if the layout restored it) shows the empty hint again —
       the next click re-seeds it. */
    const previewStore = {
      seed: null,
      listeners: new Set(),
      set(seed) {
        this.seed = seed
        for (const listener of [...this.listeners]) {
          try { listener() } catch (error) { void error }
        }
      },
      subscribe(listener) {
        this.listeners.add(listener)
        return () => { this.listeners.delete(listener) }
      },
    }

    /* The native seat hands a tab the standard props; the panel wants
       `{ scope, t }`. A session's working directory is the path of the
       workspace that accounts for it — the same value the better-sidebar seat
       delivers as `scope.cwd`. */
    /* DSH's locale service notifies on every snapshot change, and its own
       components re-render on that. The panel is not one of DSH's components,
       so it subscribes for itself: a language switch then repaints the panel
       instead of waiting for the next page load. Everything the panel draws is
       inside this wrapper — the better-sidebar tab and the native seat both go
       through it. */
    function LocaleLive(props) {
      const [tick, setTick] = useState(0)
      useEffect(() => {
        const locale = props.ctx === undefined ? undefined : props.ctx.get('locale')
        if (locale === undefined || typeof locale.subscribe !== 'function') return undefined
        const unsubscribe = locale.subscribe(() => { setTick((value) => value + 1) })
        return typeof unsubscribe === 'function' ? unsubscribe : undefined
      }, [])
      void tick
      return E(Panel, { scope: props.scope, t: props.t, visible: props.visible, dock: props.dock, ctx: props.ctx, openDiffExternal: props.openDiffExternal, mainView: props.mainView === true })
    }

    /* The conversation-area seat (issue #8): the same panel as a view tab
       beside 对话/轨迹. The session's own cwd decides the repository — the
       harness records it when the session starts in a workspace, so this is
       the same source the sidebar seats resolve through. A session without a
       cwd (blank workspace, or a host without the sessions service) shows the
       panel's repo-pick state, never an error. */
    function sessionCwdOf(ctx, sessionId) {
      if (typeof sessionId !== 'string' || sessionId === '') return undefined
      try {
        const sessions = ctx.get('sessions')
        const list = sessions !== undefined && sessions !== null ? sessions.list : undefined
        if (list === undefined || typeof list.getSnapshot !== 'function') return undefined
        const snapshot = list.getSnapshot()
        const entry = snapshot !== null && typeof snapshot === 'object' && snapshot.byId !== undefined
          && snapshot.byId[sessionId] !== undefined && snapshot.byId[sessionId] !== null
          ? snapshot.byId[sessionId] : undefined
        if (entry !== undefined && typeof entry.cwd === 'string' && entry.cwd !== '') return entry.cwd
      } catch (error) { void error }
      return undefined
    }

    /* ============================== composer git status ============================== */

    /* The input-bar Git pill (status beside the composer's tool row):
       repository + branch with change/pull/push counters, living in the host's
       'conversation.input.left' slot — the gap right of the permission chip.
       The pill and the panel are SEPARATE React trees, so cross-seat selection
       travels through this tiny module store; rememberRepo() keeps the choice
       across reloads and is the first thing the panel reads on mount, which is
       what makes "switch in the composer, open the panel later" land on the
       right repository without any extra wiring. */

    const composerRepoWatchers = new Set()   /* (sessionId, repoRoot) */
    /* (sessionId, repoRoot, source) — source is 'composer' | 'panel' so the
       seat that performed the switch can skip its own echo (v0.21.2). */
    const composerBranchWatchers = new Set()

    function rememberRepoShared(sessionId, repoRoot) {
      rememberRepo(sessionId, repoRoot)
      for (const watcher of composerRepoWatchers) {
        try { watcher(sessionId, repoRoot) } catch (error) { void error }
      }
    }

    function notifyBranchSwitched(sessionId, repoRoot, source) {
      for (const watcher of composerBranchWatchers) {
        try { watcher(sessionId, repoRoot, source) } catch (error) { void error }
      }
    }

    const PANEL_REVEAL_TTL_MS = 10000
    let panelReveal = null
    const panelRevealWatchers = new Set()
    const panelSeats = new Set()

    function visiblePanelSeatOf(sessionId) {
      for (const seat of panelSeats) {
        if (seat.sessionId === sessionId && seat.visible() === true) return seat
      }
      return null
    }

    function requestPanelReveal(sessionId, repoRoot) {
      if (typeof sessionId !== 'string' || sessionId === '') return
      if (typeof repoRoot !== 'string' || repoRoot === '') return
      panelReveal = { sessionId: sessionId, repoRoot: repoRoot, at: Date.now() }
      for (const watcher of panelRevealWatchers) {
        try { watcher() } catch (error) { void error }
      }
    }

    function takePanelReveal(sessionId) {
      const request = panelReveal
      if (request === null) return null
      if (request.sessionId !== sessionId) return null
      panelReveal = null
      if (Date.now() - request.at > PANEL_REVEAL_TTL_MS) return null
      return request
    }

    /* A service that exposes openTab is not enough: targetedOpen is the
       capability this plugin actually needs, and a tab the user disabled (or
       one that never registered) makes openTab a silent no-op. Ask the
       service before treating it as a seat, so the native sidebar still gets
       its turn instead of a button that reports success and opens nothing. */
    function betterSidebarPanelOpens(service) {
      if (betterSidebarTargets(service) !== true) return false
      if (typeof service.getTab === 'function') {
        try { if (service.getTab(TAB_ID) === undefined) return false } catch (error) { return false }
      }
      if (typeof service.isTabEnabled === 'function') {
        try { if (service.isTabEnabled(TAB_ID) !== true) return false } catch (error) { return false }
      }
      return true
    }

    function gitPanelSeatOf(ctx) {
      const services = sidebarServicesOf(ctx)
      if (betterSidebarPanelOpens(services.betterSidebar) === true) return 'betterSidebar'
      const sidebarRight = services.sidebarRight
      if (sidebarRight !== undefined && sidebarRight !== null && typeof sidebarRight.openTab === 'function') return 'native'
      return null
    }

    function openGitPanel(ctx, sessionId, cwd, repoRoot) {
      const services = sidebarServicesOf(ctx)
      const seat = gitPanelSeatOf(ctx)
      if (seat === 'betterSidebar') {
        try {
          services.betterSidebar.openTab({ type: TAB_ID, target: 'right' }, { sessionId: sessionId, cwd: cwd })
          requestPanelReveal(sessionId, repoRoot)
          return true
        } catch (error) { void error }
      }
      const sidebarRight = services.sidebarRight
      if (sidebarRight === undefined || sidebarRight === null || typeof sidebarRight.openTab !== 'function') return false
      try {
        sidebarRight.openTab(NATIVE_KIND)
        requestPanelReveal(sessionId, repoRoot)
        return true
      } catch (error) { void error }
      return false
    }

    /* The pill's own on/off switch: the same read the conversation tab's
       placement switch uses — row Config when the host serves it, always-on
       before it answers (default ON per the request). */
    function composerStatusEnabled() {
      const ready = railFormReady()
      if (ready === null) return true
      const value = ready.value !== null && typeof ready.value === 'object' ? ready.value.composerStatus : undefined
      return value !== false
    }

    /* Non-Git composer init button: default OFF so non-Git sessions stay clean
       until explicitly enabled in settings. */
    function composerInitGitEnabled() {
      const ready = railFormReady()
      if (ready === null) return false
      const value = ready.value !== null && typeof ready.value === 'object' ? ready.value.composerInitGit : undefined
      return value === true
    }

    /* Where a diff opens (issue #28). The old boolean could only say "panel" or
       "somewhere external", so the request for "double-click → right sidebar"
       had nowhere to live. One string field, three answers:
         'inline'  – the panel's own pane (default; keeps split / wrap)
         'sidebar' – the right dock (better-sidebar, else the native preview tab)
         'dock'    – the bottom workbench seat (props.openDiffExternal)
       A document written before this field existed carries only `inlineDiff`;
       false there meant "hand it off", which is today's 'sidebar'. A value the
       schema does not know falls back to the default rather than to a mystery. */
    function diffPlacementOf() {
      const ready = railFormReady()
      if (ready === null) return 'inline'
      const values = ready.value !== null && typeof ready.value === 'object' ? ready.value : {}
      const stored = values.diffPlacement
      if (stored === 'inline' || stored === 'sidebar' || stored === 'dock') return stored
      return values.inlineDiff === false ? 'sidebar' : 'inline'
    }

    const COMPOSER_POLL_MS = 30000
    const COMPOSER_ERROR_TTL_MS = 6000
    /* Line counts re-run at most this often without a real change: the two
       numstat passes are the expensive step on a big dirty tree (issue #11),
       so the pill keeps its cheap stats:false poll and refreshes lines only
       when the change set or HEAD moves — plus this slow floor for edits
       that rewrite lines in already-dirty files (nothing else in the
       fingerprint moves then). */
    const COMPOSER_STATS_MS = 90000

    /* Windows paths ride backslashes, so both pill labels cut the leaf with
       this slash-aware split instead of a bare forward-slash split — a drive
       path must read as the leaf name, not the whole path. */
    function baseNameOf(path) {
      if (typeof path !== 'string' || path === '') return ''
      const segments = path.split(/[\\/]/).filter((segment) => segment !== '')
      return segments.length > 0 ? segments[segments.length - 1] : path
    }

    /* The pill feeds the SAME keep-warm cache the panel and the prewarmer
       use (paintRepos / paintPage): a workspace the user has visited — by
       panel, by pill, or by the session-switch prewarm — re-paints the pill
       on mount with zero round trips, so switching sessions swaps the text
       instead of tearing the whole component down and back. The pill only
       ever MERGES its two fields into an existing page; a panel page with
       commits must not lose them to a pill poll. */
    function mergePaintPage(repoRoot, patch) {
      const entry = readPaintPage(repoRoot)
      const page = {}
      if (entry !== undefined) {
        if (entry.summary !== undefined) page.summary = entry.summary
        if (entry.branches !== undefined) page.branches = entry.branches
        if (entry.commits !== undefined) page.commits = entry.commits
        if (entry.hasMore !== undefined) page.hasMore = entry.hasMore
      }
      Object.assign(page, patch)
      writePaintPage(repoRoot, page)
    }

    /* The pill's repo pick order (remembered → workspace root when it is a
       repository → first row), factored out so the cached seed and the fresh
       discovery apply identically. */
    function composerPickRepoOf(sessionId, data) {
      const remembered = readRememberedRepo(sessionId)
      const paths = data.repos.map((repo) => repo.path)
      if (remembered !== undefined && paths.indexOf(remembered) >= 0) return remembered
      const workspace = workspaceRepoOf(data)
      if (workspace !== null) return workspace
      if (paths.length > 0) return paths[0]
      return null
    }

    /* Long repository/branch names: widen the label cap and, past it, run a
       hover-only seamless marquee (the official sidebar rows scroll hovered
       titles via useTitleMarquee, which this surface cannot require — this is
       the CSS twin). The label is measured after paint; only overflowing text
       switches to the duplicated-chunk structure, so short names keep the
       plain ellipsis and never animate. Duration follows the text width so a
       slightly-long name does not crawl. */
    const COMPOSER_NAME_MAX_PX = 260
    const MARQUEE_PX_PER_S = 28

    function ComposerMarqueeName(props) {
      const text = typeof props.text === 'string' ? props.text : ''
      const boxRef = useRef(null)
      const [run, setRun] = useState(false)
      const [dur, setDur] = useState('')
      useEffect(() => {
        const box = boxRef.current
        if (box === null) return undefined
        const measure = () => {
          if (boxRef.current !== box) return /* replaced or unmounted */
          /* In the running structure scrollWidth covers BOTH chunks (each has
             28px right padding), so the single-label text width is half minus
             that 28px seam; comparing that against clientWidth lets the marquee
             exit cleanly as soon as the container grows wide enough. */
          if (box.clientWidth <= 0) return
          const half = run === true ? box.scrollWidth / 2 : box.scrollWidth
          const overflow = run === true ? Math.max(0, half - 28) > box.clientWidth + 1 : box.scrollWidth > box.clientWidth + 1
          setRun((prev) => (prev === overflow ? prev : overflow))
          const unit = run === true ? half : box.scrollWidth
          const nextDur = overflow === true ? (unit / MARQUEE_PX_PER_S).toFixed(2) + 's' : ''
          setDur((prev) => (prev === nextDur ? prev : nextDur))
        }
        measure()
        let observer = null
        if (typeof ResizeObserver === 'function') {
          observer = new ResizeObserver(measure)
          observer.observe(box)
        }
        /* Webfonts land after paint and change text metrics — re-measure once. */
        let frame = 0
        const fonts = document.fonts
        if (fonts !== undefined && fonts !== null && fonts.ready !== undefined && typeof fonts.ready.then === 'function') {
          fonts.ready.then(() => { frame = requestAnimationFrame(measure) }, () => {})
        }
        return () => {
          if (observer !== null) observer.disconnect()
          if (frame !== 0) cancelAnimationFrame(frame)
        }
      }, [text, run])
      if (run !== true) {
        return E('span', { ref: boxRef, className: 'board-cs-name' }, text)
      }
      return E('span', { ref: boxRef, className: 'board-cs-name board-cs-mrun', style: dur !== '' ? { '--board-cs-marquee-dur': dur } : undefined },
        E('span', { className: 'board-cs-run' },
          E('span', { className: 'board-cs-chunk' }, text),
          E('span', { className: 'board-cs-chunk', 'aria-hidden': 'true' }, text)))
    }

    /* ---- ModelRoutePicker (issue #19) ------------------------------------
       The panel-side model + reasoning picker, bound to the SAME session model
       route the composer's own selector writes: the host's ui-model-selection
       plugin exposes the modelDirectories resolver, and directoryFor(sessionId)
       hands out the session-scoped directory whose select() IS
       sessions.selectModel — so this picker, the composer pill and the /model
       command can never disagree. The VIEW is hand-drawn (ModelSelect is not
       exported from the official package); the DATA and the selection semantics
       are official end to end. The resolver arrives through a soft inject into
       a module-level ref (a bare `ctx.modelDirectories` read throws "without
       inject" on a real host — cordis gates EVERY property read behind an
       inject declaration); until it lands, and on any older host, the picker
       hides itself instead of throwing, and the AI-write button still works
       through the host's served-models fallback. */
    /* alpha.4 hides the Off reasoning effort for the official DeepSeek
       providers: account-backed routes should never expose "off" as a served
       choice, while a model whose provider DEFAULT is off keeps that one row
       (otherwise the default itself would be unselectable). This mirrors
       ui-model-selection's OFF_HIDDEN_PROVIDERS / hidesOff rule. */
    const OFF_HIDDEN_PROVIDERS = new Set(['deepseek-account', 'deepseek-official'])
    /* A listing badge's text may be a literal string or a language table
       (llm-deepseek only accepts lowercase language ids plus "en"). The
       official ModelSelect resolves this through its slot inject, which a
       panel-side picker cannot see; read the active tag here the same way the
       dictionary does, and fall back to English exactly like the host. */
    function modelBadgeTextOf(ctx, badge) {
      if (badge === null || typeof badge !== 'object') return ''
      const text = badge.text
      if (typeof text === 'string') return text
      if (text === null || typeof text !== 'object') return ''
      const tag = activeLocaleOf(ctx).toLowerCase()
      const keys = []
      if (tag !== '') {
        keys.push(tag)
        const primary = tag.split('-')[0]
        if (primary !== '' && primary !== tag) keys.push(primary)
      }
      keys.push('en')
      for (const key of keys) {
        const candidate = text[key]
        if (typeof candidate === 'string' && candidate !== '') return candidate
      }
      return ''
    }
    let modelDirectoriesRef = null
    const modelDirectorySubs = new Set()
    function effectiveAiRouteOf(sessionId, settings) {
      const fixedModel = settings && typeof settings.model === 'string' ? settings.model.trim() : ''
      const fixedReasoning = settings && typeof settings.reasoning === 'string' ? settings.reasoning.trim() : ''
      if (fixedModel !== '') return { model: fixedModel, reasoning: fixedReasoning }
      const resolver = modelDirectoriesRef
      if (resolver !== null && resolver !== undefined && typeof resolver.directoryFor === 'function') {
        try {
          const dir = resolver.directoryFor(typeof sessionId === 'string' && sessionId !== '' ? sessionId : 'default')
          const snap = dir && dir.store && typeof dir.store.getSnapshot === 'function'
            ? dir.store.getSnapshot()
            : (dir && typeof dir.getSnapshot === 'function' ? dir.getSnapshot() : null)
          const cur = snap && snap.current ? snap.current : null
          if (cur && typeof cur.provider === 'string' && cur.provider !== ''
            && typeof cur.model === 'string' && cur.model !== ''
            && cur.provider.indexOf('/') < 0 && cur.model.indexOf('/') < 0) {
            const effort = fixedReasoning !== '' ? fixedReasoning
              : (typeof cur.reasoningEffort === 'string' ? cur.reasoningEffort : '')
            return { model: cur.provider + '/' + cur.model, reasoning: effort }
          }
        } catch (error) { void error }
      }
      return { model: '', reasoning: fixedReasoning }
    }
    function ModelRoutePicker(props) {
      const t = props.t
      const sessionId = typeof props.sessionId === 'string' && props.sessionId !== '' ? props.sessionId : 'default'
      const [injectVersion, setInjectVersion] = useState(0)
      const [directory, setDirectory] = useState(null)
      const [state, setState] = useState(null)
      const [open, setOpen] = useState(false)
      const [pane, setPane] = useState('root')
      const rootRef = useRef(null)
      /* The soft inject may land AFTER first paint (apply runs once, this slot
         mounts per session view): re-render when the module ref refills. */
      useEffect(() => {
        const bump = () => setInjectVersion((v) => v + 1)
        modelDirectorySubs.add(bump)
        return () => modelDirectorySubs.delete(bump)
      }, [])
      const resolver = modelDirectoriesRef
      const ok = resolver !== undefined && resolver !== null && typeof resolver.directoryFor === 'function'
      /* Resolve the session-scoped directory once per session; subscribe AFTER
         taking the snapshot so a change that lands between the two is not lost. */
      useEffect(() => {
        if (ok !== true) return undefined
        let dir = null
        try { dir = resolver.directoryFor(sessionId) } catch (error) { void error }
        if (dir === null || dir === undefined) return undefined
        setState(dir.store.getSnapshot())
        setDirectory(dir)
        /* Snapshot and subscription live on dir.store (uSES-safe); load()/
           select() hang directly off the directory. */
        return dir.store.subscribe(() => setState(dir.store.getSnapshot()))
      }, [ok, resolver, sessionId, injectVersion])
      /* The catalog loads on mount; failures surface through the store and the
         menu shows them. A rejected load must not unmount or disable anything. */
      useEffect(() => {
        if (directory === null) return undefined
        directory.load().catch(() => {})
        return undefined
      }, [directory])
      /* Outside close. pointerdown + capture: the change list captures
         pointerdown for the rubber band, so a plain mousedown listener can
         miss the very click that opened another menu (v0.19.2 lesson). */
      useEffect(() => {
        if (open !== true) return undefined
        const close = (event) => {
          const root = rootRef.current
          if (root !== null && root.contains(event.target) === true) return
          setOpen(false)
          setPane('root')
        }
        document.addEventListener('pointerdown', close, true)
        return () => document.removeEventListener('pointerdown', close, true)
      }, [open])
      if (ok !== true || directory === null) return null
      const s = state === null ? directory.getSnapshot() : state
      const current = s === null || s.current === undefined ? null : s.current
      const busy = s !== null && s.pending !== null && s.pending !== undefined
      const groups = s === null || s.groups === undefined ? [] : s.groups
      /* The current route's reasoning table, looked up through the SAME
         directory groups the menu renders (official effectiveEffort rule). */
      let routeGroup = null
      let routeModel = null
      if (current !== null) {
        routeGroup = groups.filter((row) => row.id === current.provider)[0] || null
        routeModel = routeGroup === null ? null : routeGroup.models.filter((row) => row.id === current.model)[0] || null
      }
      const reasoning = routeModel === null || routeModel.reasoning === undefined ? undefined : routeModel.reasoning
      const effectiveEffort = current === null ? undefined : current.reasoningEffort !== undefined ? current.reasoningEffort : reasoning === undefined ? undefined : reasoning.defaultEffort
      const effortName = (effort) => {
        if (reasoning !== undefined) {
          const hit = reasoning.efforts.filter((row) => row.id === effort)[0]
          if (hit !== undefined) return hit.name
        }
        return effort === undefined ? t('modelRoute.effortDefault') : effort
      }
      const effortLabel = current === null ? '' : reasoning === undefined
        ? (current.reasoningEffort === undefined ? '' : current.reasoningEffort)
        : (effectiveEffort === undefined ? t('modelRoute.effortDefault') : effortName(effectiveEffort))
      const modelName = current === null ? '' : routeModel === null ? current.model : routeModel.name
      /* Listing badges are optional and independently translated; a model
         without one renders exactly as before. Unknown tones fall to neutral,
         matching the host's listing decoder. */
      const badgeOf = (model) => {
        if (model === null || model === undefined || model.badge === null || typeof model.badge !== 'object') return null
        const text = modelBadgeTextOf(props.ctx, model.badge)
        if (text === '') return null
        const tone = model.badge.tone === 'info' || model.badge.tone === 'success' || model.badge.tone === 'warning' ? model.badge.tone : 'neutral'
        return { text: text, tone: tone }
      }
      const badgeNode = (model) => {
        const badge = badgeOf(model)
        return badge === null ? null : E('span', { className: 'board-mrp-badge', 'data-tone': badge.tone }, badge.text)
      }
      const routeBadge = badgeOf(routeModel)
      const hidesOff = current !== null && OFF_HIDDEN_PROVIDERS.has(current.provider)
      const offeredEfforts = reasoning === undefined ? [] : hidesOff
        ? reasoning.efforts.filter((row) => row.id !== 'off' || row.id === reasoning.defaultEffort)
        : reasoning.efforts
      const effortChoices = reasoning === undefined ? [] : ([
        ...(reasoning.defaultEffort === undefined ? [{ key: 'provider-default', effort: undefined, label: t('modelRoute.effortDefault') }] : []),
        ...offeredEfforts.map((row) => ({ key: row.id, effort: row.id, label: row.name })),
      ])
      const closeMenu = () => { setOpen(false); setPane('root') }
      const choose = (selection) => {
        void directory.select(selection).then((result) => {
          if (result !== undefined && result !== null && result.ok !== true) return
          closeMenu()
        }).catch(() => {})
      }
      const triggerTitle = t('modelRoute.trigger') + (current === null ? '' : ' · ' + current.provider + '/' + current.model + (effortLabel === '' ? '' : ' · ' + effortLabel))
      return E('div', { className: 'board-mrp-root', ref: rootRef },
        E('button', {
          type: 'button',
          className: 'board-btn board-btn-small board-mrp-trigger',
          'data-open': open === true ? 'true' : undefined,
          title: triggerTitle,
          onClick: () => { setOpen(!open); setPane('root') },
        },
          E(Icon, { name: 'settings', size: 11 }),
          routeBadge === null ? null : E('span', { className: 'board-mrp-badge', 'data-tone': routeBadge.tone }, routeBadge.text),
          E('span', { className: 'board-mrp-label' }, current === null ? t('modelRoute.pick') : modelName),
          effortLabel === '' ? null : E('span', { className: 'board-mrp-effort' }, effortLabel),
          E(Icon, { name: 'chevron', size: 9 })),
        open !== true ? null : E('div', { className: 'board-cs-menu board-mrp-menu', role: 'menu' },
          s !== null && typeof s.error === 'string' && s.error !== ''
            ? E('div', { className: 'board-mrp-error', role: 'status' }, s.error)
            : null,
          pane === 'root'
            ? [
              E('button', {
                type: 'button', key: 'model', className: 'board-cs-item board-mrp-row', disabled: busy === true,
                onClick: () => setPane('model'),
              },
                E('span', { className: 'board-mrp-row-label' }, t('modelRoute.modelRow')),
                E('span', { className: 'board-mrp-row-value' }, current === null ? t('modelRoute.pick') : modelName),
                E('span', { className: 'board-mrp-row-arrow' }, E(Icon, { name: 'chevron', size: 9 }))),
              E('button', {
                type: 'button', key: 'effort', className: 'board-cs-item board-mrp-row', disabled: busy === true || current === null || effortChoices.length === 0,
                onClick: () => setPane('effort'),
              },
                E('span', { className: 'board-mrp-row-label' }, t('modelRoute.effortRow')),
                E('span', { className: 'board-mrp-row-value' }, effortChoices.length === 0 ? '' : (effortLabel === '' ? t('modelRoute.effortDefault') : effortLabel)),
                E('span', { className: 'board-mrp-row-arrow' }, E(Icon, { name: 'chevron', size: 9 }))),
            ]
            : [
              E('button', {
                type: 'button', key: 'back', className: 'board-cs-item board-mrp-back', disabled: busy === true,
                onClick: () => setPane('root'),
              }, '‹ ' + (pane === 'model' ? t('modelRoute.modelRow') : t('modelRoute.effortRow'))),
            ],
          pane === 'model' && groups.length === 0
            ? E('div', { className: 'board-mrp-empty' }, t('modelRoute.empty'))
            : null,
          pane === 'model' && groups.map((group) => E(Fragment, { key: group.id },
            E('div', { className: 'board-mrp-group' }, group.name === undefined || group.name === null || group.name === '' ? group.id : group.name),
            group.models.map((model) => {
              const selected = current !== null && current.provider === group.id && current.model === model.id
              return E('button', {
                type: 'button', key: model.id, className: 'board-cs-item', 'data-current': selected === true ? 'true' : undefined,
                disabled: busy === true,
                title: group.id + '/' + model.id,
                onClick: () => choose({ provider: group.id, model: model.id }),
              },
                E('span', { className: 'board-cs-item-name' }, model.name === undefined || model.name === null ? model.id : model.name),
                badgeNode(model),
                E('span', { className: 'board-cs-item-note' }, selected === true ? E(Icon, { name: 'check', size: 11 }) : null))
            }))),
          pane === 'effort' && current !== null && effortChoices.map((level) => {
            const selected = effectiveEffort === level.effort
            return E('button', {
              type: 'button', key: level.key, className: 'board-cs-item', 'data-current': selected === true ? 'true' : undefined,
              disabled: busy === true,
              onClick: () => choose({ provider: current.provider, model: current.model, reasoningEffort: level.effort }),
            },
              E('span', { className: 'board-cs-item-name' }, level.label),
              E('span', { className: 'board-cs-item-note' }, selected === true ? E(Icon, { name: 'check', size: 11 }) : null))
          })))
    }

    const COMPOSER_SAFETY_PX = 8

    function parsePx(value) {
      const n = parseFloat(value)
      return Number.isFinite(n) ? n : 0
    }

    function naturalOuterWidthOf(el) {
      if (el === null || el === undefined || el.nodeType !== 1) return 0
      let style = null
      try { style = window.getComputedStyle(el) } catch (error) { void error }
      if (style !== null && (style.display === 'none' || style.visibility === 'hidden' || style.position === 'absolute' || style.position === 'fixed')) return 0
      const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : { width: 0, height: 0 }
      const scrollW = typeof el.scrollWidth === 'number' ? el.scrollWidth : 0
      const boxW = Math.max(rect.width || 0, scrollW)
      if (boxW <= 0 && (rect.height || 0) <= 0) return 0
      const ml = style !== null && style.marginLeft !== 'auto' ? parsePx(style.marginLeft) : 0
      const mr = style !== null && style.marginRight !== 'auto' ? parsePx(style.marginRight) : 0
      return boxW + ml + mr
    }

    function measureComposerAvailableWidth(rowNode, rootNode) {
      if (rowNode === null || rowNode === undefined || rootNode === null || rootNode === undefined) return null
      const chain = []
      let cur = rootNode
      while (cur !== null && cur !== undefined && cur !== rowNode) {
        chain.push(cur)
        cur = cur.parentElement
      }
      if (cur !== rowNode || chain.length === 0) return null
      let rowStyle = null
      try { rowStyle = window.getComputedStyle(rowNode) } catch (error) { void error }
      const rowPad = rowStyle !== null ? parsePx(rowStyle.paddingLeft) + parsePx(rowStyle.paddingRight) : 0
      let remaining = (rowNode.clientWidth || 0) - rowPad
      if (remaining <= 0) return 0
      /* Walk from rowNode down to rootNode's parent, subtracting every visible
         sibling's natural width and flex column-gap at each container level.
         Because rootNode itself is excluded, this measurement is one-way and
         never oscillates when the Git pill resizes. */
      for (let i = chain.length - 1; i >= 0; i -= 1) {
        const container = i === chain.length - 1 ? rowNode : chain[i + 1]
        const branch = chain[i]
        let style = null
        try { style = window.getComputedStyle(container) } catch (error) { void error }
        if (container !== rowNode && style !== null) {
          remaining -= parsePx(style.paddingLeft) + parsePx(style.paddingRight)
            + parsePx(style.borderLeftWidth) + parsePx(style.borderRightWidth)
        }
        const gap = style !== null ? (parsePx(style.columnGap) || parsePx(style.gap)) : 0
        let visibleSiblings = 0
        const kids = container.children
        if (kids !== undefined && kids !== null) {
          for (let k = 0; k < kids.length; k += 1) {
            const child = kids[k]
            if (child === branch) { visibleSiblings += 1; continue }
            const w = naturalOuterWidthOf(child)
            if (w > 0) {
              remaining -= w
              visibleSiblings += 1
            }
          }
        }
        if (visibleSiblings > 1 && gap > 0) remaining -= gap * (visibleSiblings - 1)
      }
      return Math.max(0, Math.floor(remaining - COMPOSER_SAFETY_PX))
    }

    function composerBudgetOf(availableWidth, options) {
      const opts = options || {}
      const hasBranch = opts.hasBranch !== false
      const hasChanges = opts.hasChanges === true
      const hasAheadBehind = opts.hasAheadBehind === true
      const singleRepo = opts.singleRepo === true
      if (typeof availableWidth !== 'number' || !Number.isFinite(availableWidth)) {
        return { density: 'medium', maxWidth: null, repoMax: 120, branchMax: 96 }
      }
      const avail = Math.max(0, Math.floor(availableWidth))
      const statsWide = hasChanges ? 78 : 0
      const statsCompact = hasChanges ? 36 : 0
      const abPx = hasAheadBehind ? 28 : 0
      const repoChromeWide = singleRepo ? 26 : 39
      const repoChromeMed = 26
      const repoChromeNarrow = 24
      const branchChrome = hasBranch ? (42 + abPx) : 0
      const wideThreshold = repoChromeWide + branchChrome + statsWide + (hasBranch ? 170 : 110)
      const mediumThreshold = repoChromeMed + branchChrome + statsCompact + (hasBranch ? 92 : 48)
      const narrowThreshold = repoChromeNarrow + branchChrome + statsCompact + (hasBranch ? 36 : 0)

      if (avail >= wideThreshold) {
        const textRoom = Math.max(0, avail - repoChromeWide - branchChrome - statsWide - 4)
        const repoMax = hasBranch ? Math.min(160, Math.max(76, Math.floor(textRoom * 0.52))) : Math.min(200, Math.max(80, textRoom))
        const branchMax = hasBranch ? Math.min(130, Math.max(64, textRoom - repoMax)) : 0
        return { density: 'wide', maxWidth: avail, repoMax: repoMax, branchMax: branchMax }
      }
      if (avail >= mediumThreshold) {
        const textRoom = Math.max(0, avail - repoChromeMed - branchChrome - statsCompact - 4)
        const repoMax = hasBranch ? Math.min(120, Math.max(44, Math.floor(textRoom * 0.52))) : Math.min(140, Math.max(44, textRoom))
        const branchMax = hasBranch ? Math.min(104, Math.max(36, textRoom - repoMax)) : 0
        return { density: 'medium', maxWidth: avail, repoMax: repoMax, branchMax: branchMax }
      }
      if (avail >= narrowThreshold) {
        const textRoom = Math.max(0, avail - repoChromeNarrow - branchChrome - statsCompact - 2)
        const branchMax = hasBranch ? Math.min(96, Math.max(32, textRoom)) : 0
        return { density: 'narrow', maxWidth: avail, repoMax: 0, branchMax: branchMax }
      }
      return { density: 'compact', maxWidth: avail, repoMax: 0, branchMax: 0 }
    }

    function ComposerGitStatus(props) {
      const ctx = props.ctx
      const t = props.t
      const sessionId = typeof props.sessionId === 'string' && props.sessionId !== '' ? props.sessionId : 'default'
      const [enabled, setEnabled] = useState(() => composerStatusEnabled())
      const [initGitEnabled, setInitGitEnabled] = useState(() => composerInitGitEnabled())
      const [cwd, setCwd] = useState(() => sessionCwdOf(ctx, sessionId))
      /* Warm first paint: a workspace the panel, the pill or the prewarmer
         has already visited starts from the keep-warm cache, so a session
         switch swaps text instead of flashing through an empty pill. */
      const [repoState, setRepoState] = useState(() => {
        const cwd0 = sessionCwdOf(ctx, sessionId)
        if (cwd0 === undefined) return null
        const cached = readPaintRepos(cwd0)
        return cached === undefined ? null : cached
      })
      const [repoRoot, setRepoRoot] = useState(() => {
        const cwd0 = sessionCwdOf(ctx, sessionId)
        if (cwd0 === undefined) return null
        const cached = readPaintRepos(cwd0)
        return cached === undefined ? null : composerPickRepoOf(sessionId, cached)
      })
      const [summary, setSummary] = useState(null)
      const [menu, setMenu] = useState(null)
      const [combinedTab, setCombinedTab] = useState('branch')
      const [branchList, setBranchList] = useState(null)
      const [branchLoading, setBranchLoading] = useState(false)
      const [checkingOut, setCheckingOut] = useState('')
      const [error, setError] = useState('')
      const [tick, setTick] = useState(0)
      const [repoTick, setRepoTick] = useState(0)
      const [initBusy, setInitBusy] = useState(false)
      /* Uncommitted line churn (+n −m), fetched lazily: only when the change
         set or HEAD moves — never on the ambient 30s tick by itself (the
         root tag keeps a previous repository's numbers from leaking into
         this one's pill). */
      const [lineStats, setLineStats] = useState(null)
      const statsStampRef = useRef('')
      const statsAtRef = useRef(0)
      const rootRef = useRef(null)
      const [budget, setBudget] = useState(() => composerBudgetOf(null))
      const [rowNode, setRowNode] = useState(null)
      const metricsRef = useRef({ hasBranch: false, hasChanges: false, hasAheadBehind: false, singleRepo: true })
      const measureFnRef = useRef(null)

      /* The composer row may already be locked to a single line by
         dsh-composer-toolbar (or this plugin's own earlier pass), so wrapping
         is not a reliable way to find it. Take the nearest flex ancestor that
         owns the primary action button instead. Measure the actual remaining
         space after subtracting sibling controls (permission button, model
         picker, primary action) so the pill scales down smoothly without ever
         overlapping or compressing neighbouring controls. */
      const attachRoot = useCallback((node) => {
        rootRef.current = node
        let row = null
        let parent = node === null || node === undefined ? null : node.parentElement
        while (parent !== null && parent !== undefined) {
          let style = null
          try { style = window.getComputedStyle(parent) } catch (error) { void error }
          if (style !== null && style.display === 'flex'
            && (parent.hasAttribute('data-dct-row') === true
              || (typeof parent.querySelector === 'function' && parent.querySelector('button[class*="primary"]') !== null)
              || style.flexWrap === 'wrap')) { row = parent; break }
          parent = parent.parentElement
        }
        setRowNode(row)
      }, [])
      useEffect(() => {
        const root = rootRef.current
        if (rowNode === null || root === null) return undefined
        rowNode.setAttribute('data-dsh-git-plus-row', '')
        const taggedTools = []
        const taggedSlots = []
        const chain = []
        let cur = root
        while (cur !== null && cur !== undefined && cur !== rowNode) {
          chain.push(cur)
          cur = cur.parentElement
        }
        if (cur === rowNode && chain.length >= 2) {
          const toolsEl = chain[chain.length - 1]
          toolsEl.setAttribute('data-dsh-git-plus-tools', '')
          taggedTools.push(toolsEl)
          for (let i = 1; i < chain.length - 1; i += 1) {
            chain[i].setAttribute('data-dsh-git-plus-slot', '')
            taggedSlots.push(chain[i])
          }
        }
        let rafId = 0
        const measure = () => {
          rafId = 0
          const avail = measureComposerAvailableWidth(rowNode, root)
          const next = composerBudgetOf(avail, metricsRef.current)
          setBudget((prev) => (prev.density === next.density
            && prev.maxWidth === next.maxWidth
            && prev.repoMax === next.repoMax
            && prev.branchMax === next.branchMax ? prev : next))
        }
        const scheduleMeasure = () => {
          if (rafId !== 0) return
          if (typeof requestAnimationFrame === 'function') rafId = requestAnimationFrame(measure)
          else measure()
        }
        measureFnRef.current = scheduleMeasure
        measure()
        let resizeObserver = null
        if (typeof ResizeObserver === 'function') {
          resizeObserver = new ResizeObserver(scheduleMeasure)
          resizeObserver.observe(rowNode)
          if (rowNode.children !== undefined && rowNode.children !== null) {
            for (let i = 0; i < rowNode.children.length; i += 1) {
              const child = rowNode.children[i]
              if (child !== root) resizeObserver.observe(child)
            }
          }
          for (let t = 0; t < taggedTools.length; t += 1) {
            const kids = taggedTools[t].children
            if (kids !== undefined && kids !== null) {
              for (let k = 0; k < kids.length; k += 1) {
                const kid = kids[k]
                if (kid !== root && (typeof kid.contains !== 'function' || kid.contains(root) !== true)) {
                  resizeObserver.observe(kid)
                }
              }
            }
          }
        }
        let mutationObserver = null
        if (typeof MutationObserver === 'function') {
          mutationObserver = new MutationObserver((records) => {
            for (let i = 0; i < records.length; i += 1) {
              const target = records[i].target
              if (target !== root && (typeof root.contains !== 'function' || root.contains(target) !== true)) {
                scheduleMeasure()
                return
              }
            }
          })
          mutationObserver.observe(rowNode, { childList: true, subtree: true, characterData: true })
        }
        window.addEventListener('resize', scheduleMeasure)
        return () => {
          measureFnRef.current = null
          if (rafId !== 0 && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
          if (resizeObserver !== null) resizeObserver.disconnect()
          if (mutationObserver !== null) mutationObserver.disconnect()
          window.removeEventListener('resize', scheduleMeasure)
          rowNode.removeAttribute('data-dsh-git-plus-row')
          for (let i = 0; i < taggedTools.length; i += 1) taggedTools[i].removeAttribute('data-dsh-git-plus-tools')
          for (let i = 0; i < taggedSlots.length; i += 1) taggedSlots[i].removeAttribute('data-dsh-git-plus-slot')
        }
      }, [rowNode])

      /* The switch flips live through the same rail-config notify walk the
         settings card and the conversation tab ride. */
      useEffect(() => {
        const sync = () => {
          setEnabled(composerStatusEnabled())
          setInitGitEnabled(composerInitGitEnabled())
        }
        sync()
        return subscribeRailConfig(sync)
      }, [])

      /* cwd follows the session list, exactly like ConversationPanel. */
      useEffect(() => {
        let alive = true
        const sync = () => { if (alive === true) setCwd(sessionCwdOf(ctx, sessionId)) }
        sync()
        let unsubscribe
        try {
          const sessions = ctx.get('sessions')
          const list = sessions !== undefined && sessions !== null ? sessions.list : undefined
          if (list !== undefined && list !== null && typeof list.subscribe === 'function') unsubscribe = list.subscribe(sync)
        } catch (error) { void error }
        return () => {
          alive = false
          if (typeof unsubscribe === 'function') { try { unsubscribe() } catch (error) { void error } }
        }
      }, [ctx, sessionId])

      /* Discovery per workspace; the pick order matches the panel's (remembered
         repo → workspace root when it is a repository → first row). */
      useEffect(() => {
        if (cwd === undefined || enabled !== true) { setRepoState(null); setRepoRoot(null); setSummary(null); return undefined }
        let cancelled = false
        const applyRepos = (data) => {
          setRepoState(data)
          setRepoRoot(composerPickRepoOf(sessionId, data))
        }
        /* Warm seed first: a workspace the panel, the pill or the prewarmer
           already visited paints its labels this tick; the request below
           silently re-proves them. A failed refresh must not evict a good
           seed — only fall back to the empty state when nothing is on
           screen. */
        const seeded = readPaintRepos(cwd)
        if (seeded !== undefined) applyRepos(seeded)
        void (async () => {
          try {
            const data = await request('repos', { cwd: cwd, extraPaths: readManualRepos(sessionId) })
            if (cancelled === true) return
            writePaintRepos(cwd, data)
            applyRepos(data)
          } catch (error) { void error; if (cancelled !== true && seeded === undefined) setRepoState({ repos: [], isRepo: false }) }
        })()
        return () => { cancelled = true }
      }, [cwd, sessionId, enabled, repoTick])

      /* Summary on a slow poll: branch, ahead/behind and the change counters.
         The panel keeps its own 12s poll for its bigger surface; 30s here is
         only the ambient state, never a correctness dependency. */
      useEffect(() => {
        if (repoRoot === null || enabled !== true) { setSummary(null); setLineStats(null); return undefined }
        let cancelled = false
        const load = async () => {
          try {
            const data = await request('summary', { cwd: cwd, repoRoot: repoRoot, stats: false })
            if (cancelled === true) return
            setSummary(data)
            /* Stale-while-revalidate both ways: our poll keeps the warm page
               (panel / prewarm / seed) fresh, and a warm page seeds the NEXT
               mount with zero round trips. Merge only our field — a panel
               page keeps its commits. */
            mergePaintPage(repoRoot, { summary: data })
            /* Line counts ride the same tick only when something actually
               moved (any status/path change or a new HEAD), or when the slow
               floor elapsed for in-place edits of dirty files. A clean tree
               skips the numstat passes entirely and just zeroes the badges. */
            const fingerprint = composerFingerprintOf(data)
            const stamp = repoRoot + '::' + fingerprint
            const now = Date.now()
            const count = data.changes === null || typeof data.changes !== 'object' ? 0 : data.changes.staged.length + data.changes.unstaged.length + data.changes.untracked.length
            if (count === 0) {
              statsStampRef.current = stamp
              statsAtRef.current = now
              setLineStats({ root: repoRoot, additions: 0, deletions: 0 })
            } else if (stamp !== statsStampRef.current || now - statsAtRef.current >= COMPOSER_STATS_MS) {
              try {
                const pack = await request('stats', { cwd: cwd, repoRoot: repoRoot })
                if (cancelled === true) return
                statsStampRef.current = stamp
                statsAtRef.current = now
                setLineStats(Object.assign({ root: repoRoot }, composerStatsLinesOf(pack)))
              } catch (statsError) { void statsError }
            }
          } catch (error) { void error }
        }
        const seed = readPaintPage(repoRoot)
        if (seed !== undefined && seed.summary !== undefined && seed.summary !== null) setSummary(seed.summary)
        void load()
        let inFlight = false
        const tickPoll = () => {
          if (typeof document !== 'undefined' && document.hidden === true) return
          if (inFlight === true) return
          inFlight = true
          void load().finally(() => { inFlight = false })
        }
        const timer = setInterval(tickPoll, COMPOSER_POLL_MS)
        return () => { cancelled = true; clearInterval(timer) }
      }, [cwd, repoRoot, enabled, tick])

      /* The panel picking a repo (or this pill picking one in another seat)
         lands here: follow it so both seats always show the same repository. */
      useEffect(() => {
        const watcher = (sid, root) => {
          if (sid !== sessionId || typeof root !== 'string' || root === '') return
          setRepoRoot((current) => (current === root ? current : root))
          setSummary(seedSummaryOf(root))
          setBranchList(null)
          setTick((value) => value + 1)
        }
        composerRepoWatchers.add(watcher)
        return () => { composerRepoWatchers.delete(watcher) }
      }, [sessionId])

      /* A branch switched in the panel (or here) refreshes the summary now
         instead of at the next poll tick. */
      useEffect(() => {
        const watcher = (sid, root, source) => {
          if (sid !== sessionId || source === 'composer') return
          setRepoTick((value) => value + 1)
          setTick((value) => value + 1)
        }
        composerBranchWatchers.add(watcher)
        return () => { composerBranchWatchers.delete(watcher) }
      }, [sessionId])

      /* Click-away closes the dropdown; nothing here is anchored to a panel
         (.board-root) — the pill lives in the host's composer DOM, so the menu
         is positioned inside this relative root. */
      useEffect(() => {
        if (menu === null) return undefined
        const close = (event) => {
          const el = rootRef.current
          if (el !== null && el !== undefined && event.target !== null && event.target !== undefined
            && typeof Node === 'function' && event.target instanceof Node === true && el.contains(event.target) === true) return
          setMenu(null)
        }
        document.addEventListener('mousedown', close)
        return () => document.removeEventListener('mousedown', close)
      }, [menu])

      useEffect(() => {
        if (error === '') return undefined
        const timer = setTimeout(() => { setError('') }, COMPOSER_ERROR_TTL_MS)
        return () => clearTimeout(timer)
      }, [error])

      if (enabled !== true) return null
      const data = repoState
      if (data === null) return null
      if (data.isRepo !== true && (data.repos === undefined || data.repos.length === 0)) {
        if (initGitEnabled !== true || typeof cwd !== 'string' || cwd === '') return null
        const onInitFromComposer = async () => {
          if (initBusy === true) return
          setInitBusy(true)
          setError('')
          try {
            await request('repoInit', { cwd: cwd })
            clearPaintRepos(cwd)
            setRepoTick((value) => value + 1)
            setTick((value) => value + 1)
            notifyBranchSwitched(sessionId, cwd, 'composer')
          } catch (caught) {
            setError(caught instanceof Error ? caught.message : String(caught))
          } finally {
            setInitBusy(false)
          }
        }
        return E('div', {
          ref: attachRoot, className: 'board-cs-root board-cs-init', 'data-dsh-git-board-status': '',
        },
          E('button', {
            type: 'button',
            className: 'board-cs-init-btn',
            title: t('repo.initHint'),
            'data-action': 'composer-init-git',
            disabled: initBusy === true,
            onClick: () => { void onInitFromComposer() },
          }, E(Icon, { name: 'repo', size: 12 }), E('span', null, initBusy === true ? t('repo.initBusy') : t('repo.init'))),
          error === '' ? null : E('span', { className: 'board-cs-error', title: error }, error))
      }
      const repoPaths = data.repos.map((repo) => repo.path)
      /* Keep the menu reachable for a single checkout: it holds the manual
         path entry that opens a repository outside the workspace scan. */
      const singleRepo = repoPaths.length === 0
      /* Show the folder the user actually opened. The remote leaf can be a
         fork's upstream name ("dsh-git-board" cloned from
         "dsh-ide-git") and made the composer look like a different project. */
      const repoName = typeof repoRoot === 'string' && repoRoot !== '' ? baseNameOf(repoRoot) : t('repo.label')
      const branchName = summary !== null && typeof summary.branch === 'string' && summary.branch !== '' ? summary.branch : null
      const detached = summary !== null && summary.detached === true
      const ahead = summary !== null && typeof summary.ahead === 'number' ? summary.ahead : 0
      const behind = summary !== null && typeof summary.behind === 'number' ? summary.behind : 0
      const changesCount = summary !== null && summary.changes !== null && typeof summary.changes === 'object'
        ? summary.changes.staged.length + summary.changes.unstaged.length + summary.changes.untracked.length
        : null
      /* File-level add/del split (status letters, free) + the lazily fetched
         line churn, assembled into one tooltip that reads as a sentence. */
      const fileSplit = composerFileSplitOf(summary)
      const linesLive = lineStats !== null && lineStats.root === repoRoot ? lineStats : null
      const changesTitle = (() => {
        let title = t('composer.changesHint')
        if (changesCount !== null && changesCount > 0) {
          title += ' · ' + fill(t('composer.fileHint'), { a: fileSplit.added, d: fileSplit.deleted })
          if (linesLive !== null) title += ' · ' + fill(t('composer.linesHint'), { ins: linesLive.additions, del: linesLive.deletions })
        }
        return title
      })()

      const panelSeat = gitPanelSeatOf(ctx)
      const openPanelDiff = () => {
        if (repoRoot === null) return
        if (visiblePanelSeatOf(sessionId) !== null) { requestPanelReveal(sessionId, repoRoot); return }
        openGitPanel(ctx, sessionId, cwd, repoRoot)
      }
      /* The bar carries one glanceable signal. File-level and line-level
         breakdown stay in the tooltip (and the Git panel one click away). */
      const statsNode = changesCount === null || changesCount === 0 ? null : E('button', {
        type: 'button',
        className: 'board-cs-stats',
        disabled: panelSeat === null,
        title: panelSeat === null ? t('diff.sidebar.unavailable') : changesTitle + ' · ' + t('action.showDiff'),
        onClick: panelSeat === null ? undefined : openPanelDiff,
      },
        E('span', { className: 'board-cs-dot', 'aria-hidden': 'true' }),
        E('span', { className: 'board-cs-count' }, String(changesCount)),
        E('span', { className: 'board-cs-unit' }, t('composer.changedUnit')))

      const loadBranchList = async () => {
        /* A warm page (panel or prewarm) fills the list this tick; the fetch
           below re-proves it. On failure keep whatever is showing. */
        const seed = readPaintPage(repoRoot)
        const seeded = seed !== undefined && seed.branches !== undefined && seed.branches !== null ? seed.branches : null
        setBranchList(seeded)
        setBranchLoading(seeded === null)
        try {
          const branchesData = await request('branches', { cwd: cwd, repoRoot: repoRoot })
          setBranchList(branchesData)
          mergePaintPage(repoRoot, { branches: branchesData })
        } catch (caught) { void caught } finally { setBranchLoading(false) }
      }
      const openBranchMenu = async () => {
        setMenu('branch')
        await loadBranchList()
      }
      const openCombinedMenu = async () => {
        setMenu('combined')
        setCombinedTab('branch')
        await loadBranchList()
      }
      const checkoutBranch = async (name) => {
        if (repoRoot === null || checkingOut !== '') return
        setCheckingOut(name)
        try {
          await request('checkout', { cwd: cwd, repoRoot: repoRoot, branch: name, confirm: true })
          setMenu(null)
          setTick((value) => value + 1)
          notifyBranchSwitched(sessionId, repoRoot, 'composer')
        } catch (caught) {
          setMenu(null)
          setError(caught instanceof Error ? caught.message : String(caught))
        } finally { setCheckingOut('') }
      }
      /* Swap to a warm summary synchronously when one exists — the null gap
         between pick and effect would paint one empty frame. */
      const seedSummaryOf = (root) => {
        if (typeof root !== 'string' || root === '') return null
        const seed = readPaintPage(root)
        return seed !== undefined && seed.summary !== undefined && seed.summary !== null ? seed.summary : null
      }

      const pickRepoRoot = (path) => {
        setMenu(null)
        setRepoRoot(path)
        setSummary(seedSummaryOf(path))
        setBranchList(null)
        setTick((value) => value + 1)
        rememberRepoShared(sessionId, path)
      }

      /* Same manual-open flow as the panel, scoped to the pill's own menu. */
      const openManualRepo = async (path) => {
        const result = await request('openRepo', { path: path })
        const row = result !== null && typeof result === 'object' ? result.repo : null
        if (row === null || typeof row.path !== 'string' || row.path === '') throw new Error('the host did not return a repository')
        setRepoState((state) => {
          if (state === null || !Array.isArray(state.repos)) return state
          const rest = state.repos.filter((entry) => entry.path !== row.path)
          return Object.assign({}, state, { repos: rest.concat([row]) })
        })
        rememberManualRepo(sessionId, row.path)
        pickRepoRoot(row.path)
        return row
      }

      const branchLabel = branchName === null ? '' : (detached === true ? t('composer.detached') : branchName)
      const nextMetrics = {
        hasBranch: branchName !== null,
        hasChanges: changesCount !== null && changesCount > 0,
        hasAheadBehind: ahead > 0 || behind > 0,
        singleRepo: singleRepo === true,
      }
      if (metricsRef.current.hasBranch !== nextMetrics.hasBranch
        || metricsRef.current.hasChanges !== nextMetrics.hasChanges
        || metricsRef.current.hasAheadBehind !== nextMetrics.hasAheadBehind
        || metricsRef.current.singleRepo !== nextMetrics.singleRepo) {
        metricsRef.current = nextMetrics
        if (typeof measureFnRef.current === 'function') measureFnRef.current()
      }
      const mergedCompact = budget.density === 'compact' && branchName !== null
      const tight = budget.density === 'compact' && budget.maxWidth !== null && budget.maxWidth < 52
      const rootStyle = {
        '--board-cs-repo-max': String(budget.repoMax) + 'px',
        '--board-cs-branch-max': String(budget.branchMax) + 'px',
      }
      if (budget.maxWidth !== null) rootStyle['--board-cs-max-w'] = String(budget.maxWidth) + 'px'
      return E('div', {
        ref: attachRoot, className: 'board-cs-root', 'data-density': budget.density, 'data-tight': tight === true ? 'true' : undefined, 'data-dsh-git-board-status': '', style: rootStyle,
      },
        E('div', { className: 'board-cs-context', role: 'group', 'aria-label': repoName + ' · ' + branchLabel },
          E('button', {
            type: 'button',
            className: 'board-cs-segment board-cs-repo',
            title: mergedCompact === true
              ? repoName + ' · ' + branchLabel
              : repoName + (singleRepo === true ? '' : ' · ' + t('composer.repoHint')),
            'aria-label': mergedCompact === true
              ? repoName + ' · ' + branchLabel
              : repoName + (singleRepo === true ? '' : '，' + t('composer.repoHint')),
            'data-open': (menu === 'repo' || menu === 'combined') ? 'true' : 'false',
            disabled: mergedCompact !== true && singleRepo === true,
            onClick: mergedCompact === true
              ? () => { if (menu !== 'combined') void openCombinedMenu(); else setMenu(null) }
              : (singleRepo === true ? undefined : () => { setMenu(menu === 'repo' ? null : 'repo') }),
          },
            E(Icon, { name: 'repo', size: 16 }),
            /* Key the label by its text: the marquee flag and duration belong
               to one name. Reusing the instance would leave the doubled-chunk
               layout active after switching from a long repo to a short one,
               and measuring that doubled layout would keep the marquee alive. */
            E('span', { className: 'board-cs-repo-name' }, E(ComposerMarqueeName, { key: 'repo:' + repoName, text: repoName })),
            singleRepo === true ? null : E('span', { className: 'board-cs-chevron' }, E(Icon, { name: 'chevron', size: 10 }))),
          branchName !== null ? E(Fragment, null,
            E('span', { className: 'board-cs-divider', 'aria-hidden': 'true' }),
            E('button', {
              type: 'button',
              className: 'board-cs-segment board-cs-branch',
              title: branchLabel + ' · ' + t('composer.branchHint'),
              'aria-label': branchLabel + '，' + t('composer.branchHint'),
              'data-open': menu === 'branch' ? 'true' : 'false',
              onClick: () => { if (menu !== 'branch') void openBranchMenu(); else setMenu(null) },
            },
              E(Icon, { name: 'branch', size: 16 }),
              E('span', { className: 'board-cs-branch-name' }, E(ComposerMarqueeName, { key: 'branch:' + branchLabel, text: branchLabel })),
              behind > 0 ? E('span', { className: 'board-cs-badge board-cs-behind', title: t('composer.behindHint') }, '↓' + String(behind)) : null,
              ahead > 0 ? E('span', { className: 'board-cs-badge board-cs-ahead', title: t('composer.aheadHint') }, '↑' + String(ahead)) : null,
              E('span', { className: 'board-cs-branch-chevron' }, E(Icon, { name: 'chevron', size: 10 })))) : null,
        ),
        statsNode,
        error !== '' ? E('span', { className: 'board-cs-error', title: error }, '×') : null,
        menu === 'combined' ? E('div', { className: 'board-cs-menu board-cs-picker', 'data-cordis-panel': '' },
          E('div', { className: 'board-cs-tabs', role: 'tablist' },
            E('button', {
              type: 'button',
              role: 'tab',
              className: 'board-cs-tab',
              'aria-selected': combinedTab === 'branch' ? 'true' : 'false',
              'data-active': combinedTab === 'branch' ? 'true' : 'false',
              onClick: () => { setCombinedTab('branch'); if (branchList === null && branchLoading !== true) void loadBranchList() },
            }, E(Icon, { name: 'branch', size: 13 }), E('span', null, t('more.branchGroup'))),
            E('button', {
              type: 'button',
              role: 'tab',
              className: 'board-cs-tab',
              'aria-selected': combinedTab === 'repo' ? 'true' : 'false',
              'data-active': combinedTab === 'repo' ? 'true' : 'false',
              onClick: () => setCombinedTab('repo'),
            }, E(Icon, { name: 'repo', size: 13 }), E('span', null, t('repo.label')))),
          combinedTab === 'repo'
            ? E(SearchPicker, {
              key: 'composer-combined-repo',
              mode: 'repo',
              t: t,
              repos: data.repos.map((row) => {
                const dirName = baseNameOf(row.path)
                return { path: row.path, name: dirName }
              }),
              current: repoRoot,
              onOpenRepo: openManualRepo,
              onPick: (path) => pickRepoRoot(path),
              onClose: () => setMenu(null),
            })
            : (branchLoading === true || branchList === null
              ? E('div', { className: 'board-cs-item board-cs-static' }, '…')
              : E(SearchPicker, {
                key: 'composer-combined-branch',
                mode: 'branch',
                t: t,
                branches: branchList.local,
                current: branchName === null ? '' : branchName,
                busyName: checkingOut,
                worktreeNote: t('composer.inWorktree'),
                onPick: (name, entry) => {
                  if (entry.head === true) { setMenu(null); return }
                  void checkoutBranch(name)
                },
                onClose: () => setMenu(null),
              })))
          : null,
        menu === 'repo' ? E('div', { className: 'board-cs-menu board-cs-picker', 'data-cordis-panel': '' },
          /* One row per checkout, labelled by the folder the user actually
             opened. The full path lives in the row tooltip, never in the chip. */
          E(SearchPicker, {
            key: 'composer-repo',
            mode: 'repo',
            t: t,
            repos: data.repos.map((row) => {
              const dirName = baseNameOf(row.path)
              return { path: row.path, name: dirName }
            }),
            current: repoRoot,
            onOpenRepo: openManualRepo,
            onPick: (path) => pickRepoRoot(path),
            onClose: () => setMenu(null),
          }))
          : null,
        menu === 'branch' ? (branchLoading === true || branchList === null
          ? E('div', { className: 'board-cs-menu', 'data-cordis-panel': '' }, E('div', { className: 'board-cs-item board-cs-static' }, '…'))
          : E('div', { className: 'board-cs-menu board-cs-picker', 'data-cordis-panel': '' },
            E(SearchPicker, {
              key: 'composer-branch',
              mode: 'branch',
              t: t,
              branches: branchList.local,
              current: branchName === null ? '' : branchName,
              busyName: checkingOut,
              worktreeNote: t('composer.inWorktree'),
              onPick: (name, entry) => {
                if (entry.head === true) { setMenu(null); return }
                void checkoutBranch(name)
              },
                onClose: () => setMenu(null),
              })))
          : null
      )
    }

    /* The conversation shell re-renders on EVERY keystroke (the composer owns
       the draft state), and the view area re-renders with it. Without a bail-out
       at this boundary that cascade dragged the ENTIRE Git panel tree — branch
       rows, graph lanes, changes — through a synchronous render per keypress
       while the Git view was the active one (typing lag, reported against
       v0.13.0). The component consumes exactly three stable props (sessionId,
       t, ctx); everything else the slot passes (inspectCall, viewRequest, …)
       changes identity per shell render and is deliberately ignored, so the
       comparator is: same session, same bindings → skip the subtree. cwd moves
       through the sessions subscription inside, not through props. */
    const ConversationPanel = memo(function ConversationPanel(props) {
      const ctx = props.ctx
      const sessionId = typeof props.sessionId === 'string' ? props.sessionId : ''
      const [cwd, setCwd] = useState(() => sessionCwdOf(ctx, sessionId))
      /* Immersive mode (issue #8 round 3): when on, the seat declares the
         host's composer-overlay contract (`data-conversation-composer-overlay`)
         and the conversation view area goes `flex: 1 1 0; min-height: 0;
         overflow: hidden` — the panel fills the WHOLE conversation height and
         scrolls inside itself, with the composer seat hidden away (CSS keeps
         the blocking approvals visible). The v0.13.2 pin-to-scrollport
         machinery below is the FALLBACK for immersive-off: it exists because
         the active view area is `flex: 1 0 auto` (content height) in the
         normal layout, which is exactly what the overlay contract replaces. */
      const [immersive, setImmersive] = useState(() => conversationImmersiveEnabled())
      useEffect(() => {
        const sync = () => { setImmersive(conversationImmersiveEnabled()) }
        sync()
        return subscribeRailConfig(sync)
      }, [])
      /* The active conversation's view area is `flex: 1 0 auto; min-height:
         auto` — it GROWS with content and scrolls inside the shared
         conversation scrollport. An auto-height panel there measured
         content-tall (a 120-commit history, a long diff), so the width-vs-
         height chrome test flipped the wide seat into the stacked sidebar
         layout and everything shifted downward (v0.13.1 report). Pin the seat
         to the scrollport's VISIBLE height instead: the panel fills exactly
         the on-screen area and scrolls internally, the way the sidebar seats
         behave. */
      const seatRef = useRef(null)
      const [seatHeight, setSeatHeight] = useState(null)
      useEffect(() => {
        const el = seatRef.current
        if (el === null) return undefined
        /* Immersive ON: the host's overlay layout owns this seat's height
           (the view area is the flex child now) — no pinning, no convergence,
           none of the scrollport arithmetic below applies. Toggling the
           setting re-runs this effect through the dependency below, so the
           fallback machinery spins back up on the way off. */
        if (immersive === true) return undefined
        /* Leftover wheel scroll, root cause: the composer seat is sticky, but a
           sticky box still occupies FLOW space inside the scrollport, so even
           with the panel seat pinned to the visible height the scrollHeight
           stays clientHeight + that flow space — the wheel could still scroll
           the whole window by exactly that leftover (user report: the layout
           fits, yet the page keeps scrolling). v0.13.3 report: content mounts
           or changes AFTER the first pass (the composer, the hero, a diff), and
           a single feedback convergence is not enough. measure() therefore
           recomputes the UNCORRECTED base (base.current) and hands off to the
           CONTROLLED CONVERGER below, which is re-run by every trigger: the
           initial mount, rAF/timeout follow-ups, the scrollport's own resize
           (ResizeObserver) and window resizes, and — new — the scrollport's
           content mutations (MutationObserver, debounced), because content
           growing later re-opens the overflow without resizing the scrollport
           itself. */
        const leftover = { current: 0 }
        const base = { current: 0 }
        /* The converger: up to FOUR rAF-spaced rounds. Each round reads
           scroll.scrollHeight - scroll.clientHeight; anything over 1px shrinks
           the seat by exactly that amount and OVERWRITES the leftover record
           (never adds — every corrected height derives from the fresh base, so
           repeated rounds cannot compound), clamped at the same 240 floor.
           Shrink-only: nothing here grows the seat back. A host without the
           conversation scrollport never reaches this code — measure() skips it
           all, silently, and never throws. */
        const converge = (scroll) => {
          let rounds = 0
          const step = () => {
            rounds += 1
            if (el.isConnected !== true) return
            const overflow = scroll.scrollHeight - scroll.clientHeight
            if (overflow <= 1) return
            leftover.current = overflow
            setSeatHeight(Math.max(240, base.current - overflow))
            if (rounds < 4) requestAnimationFrame(step)
          }
          requestAnimationFrame(step)
        }
        const measure = () => {
          let scroll = null
          try { scroll = el.closest('[data-conversation-scroll]') } catch (error) { void error }
          if (scroll === null || scroll === undefined) return
          const offset = Math.max(0, el.getBoundingClientRect().top - scroll.getBoundingClientRect().top)
          base.current = Math.round(scroll.clientHeight - offset - 8)
          const corrected = base.current - leftover.current
          if (corrected >= 240) setSeatHeight(corrected)
          converge(scroll)
        }
        measure()
        const raf = requestAnimationFrame(() => { measure() })
        const late = setTimeout(() => { measure() }, 400)
        let observer
        try {
          const scroll = el.closest('[data-conversation-scroll]')
          if (scroll !== null && scroll !== undefined && typeof ResizeObserver === 'function') {
            observer = new ResizeObserver(() => { measure() })
            observer.observe(scroll)
          }
        } catch (error) { void error }
        /* Content that mounts or changes later does not resize the scrollport,
           so the ResizeObserver stays silent while the overflow re-opens; the
           mutation watcher re-measures for it. Debounced ~120ms so a mount
           burst converges once instead of once per node. */
        let mutationObserver
        let mutationTimer = null
        try {
          const scroll = el.closest('[data-conversation-scroll]')
          if (scroll !== null && scroll !== undefined && typeof MutationObserver === 'function') {
            mutationObserver = new MutationObserver(() => {
              if (mutationTimer !== null) clearTimeout(mutationTimer)
              mutationTimer = setTimeout(() => { mutationTimer = null; measure() }, 120)
            })
            mutationObserver.observe(scroll, { childList: true, subtree: true })
          }
        } catch (error) { void error }
        window.addEventListener('resize', measure)
        return () => {
          cancelAnimationFrame(raf)
          clearTimeout(late)
          if (mutationTimer !== null) clearTimeout(mutationTimer)
          if (mutationObserver !== undefined) mutationObserver.disconnect()
          if (observer !== undefined) observer.disconnect()
          window.removeEventListener('resize', measure)
        }
      }, [immersive])
      useEffect(() => {
        let alive = true
        const sync = () => { if (alive === true) setCwd(sessionCwdOf(ctx, sessionId)) }
        sync()
        /* The session list is a live store; without a subscription a later
           start (first message in a blank session) would leave the tab on the
           no-repo chrome until the next remount. The notify walks are cheap:
           getSnapshot + a string compare, and setCwd with an identical string
           bails out without a render. */
        let unsubscribe
        try {
          const sessions = ctx.get('sessions')
          const list = sessions !== undefined && sessions !== null ? sessions.list : undefined
          if (list !== undefined && typeof list.subscribe === 'function') unsubscribe = list.subscribe(sync)
        } catch (error) { void error }
        return () => {
          alive = false
          if (typeof unsubscribe === 'function') {
            try { unsubscribe() } catch (error) { void error }
          }
        }
      }, [ctx, sessionId])
      const scope = useMemo(() => ({ cwd: cwd, sessionId: sessionId }), [cwd, sessionId])
      /* The overlay marker rides the SEAT element (a viewArea descendant): the
         host's `.scrollBody:has([data-conversation-composer-overlay])` rules
         pick it up from anywhere inside, flipping the view area to
         `flex: 1 1 0; min-height: 0; overflow: hidden` (full-height, internal
         scrolling) and the composer seat to an overlay. `data-immersive`
         drives the plugin's own CSS (composer hide + width-handle hide). */
      const immersiveAttrs = immersive === true
        ? { 'data-conversation-composer-overlay': '', 'data-immersive': '1' }
        : {}
      return E('div', Object.assign({
        ref: seatRef,
        className: 'board-conversation-seat',
        style: immersive === true ? { height: '100%' } : (seatHeight === null ? undefined : { height: seatHeight + 'px' }),
      }, immersiveAttrs), E(LocaleLive, { ctx: ctx, scope: scope, t: props.t, visible: true, mainView: true }))
    }, (prev, next) => prev.sessionId === next.sessionId && prev.t === next.t && prev.ctx === next.ctx)

    /* The native right-sidebar tab and its title chip both receive the same
       standard props; this resolves the session/workspace pair once so the
       panel publishes and the title reads the exact same standalone key. */
    function nativeScopeOf(props) {
      const workspaces = typeof props.useWorkspaces === 'function'
        ? props.useWorkspaces(NATIVE_WORKSPACE_ITEMS)
        : null
      const sessionId = typeof props.sessionId === 'string' ? props.sessionId : 'default'
      let cwd
      if (Array.isArray(workspaces)) {
        for (const item of workspaces) {
          if (item === null || typeof item !== 'object') continue
          if (!Array.isArray(item.sessionIds) || item.sessionIds.indexOf(sessionId) < 0) continue
          if (typeof item.path === 'string' && item.path !== '') cwd = item.path
          break
        }
      }
      return { cwd: cwd, sessionId: sessionId }
    }

    function NativePanel(props) {
      const scope = nativeScopeOf(props)
      const stableScope = useMemo(() => ({ cwd: scope.cwd, sessionId: scope.sessionId }), [scope.cwd, scope.sessionId])
      /* The dock actions need this tab's own identity, which only the native seat
         binds; the better-sidebar door has no sidebarRight tab id and therefore
         wires nothing (a panel hosted elsewhere must not float a foreign tab). */
      const dock = readDockInfo(props.useTabInfo, props.ctx)
      return E(LocaleLive, { ctx: props.ctx, scope: stableScope, t: props.t, visible: true, dock: dock })
    }

    /* The native seat's chip title (v0.34.3): the body slot alone leaves the
       tab bare next to host tabs that ship a glyph (Files draws its folder).
       The host's title slot receives the tab information hook; the fragment's
       children become direct children of dockkit's flex title row, so the
       icon and the text are spaced by that row's own gap. */
    function NativeTitle(props) {
      const info = typeof props.useTabInfo === 'function' ? props.useTabInfo() : null
      const tab = info === null || info === undefined ? null : info.tab
      const scope = nativeScopeOf(props)
      const [, setStandaloneTick] = useState(0)
      useEffect(() => standaloneStore.subscribe(() => { setStandaloneTick((value) => value + 1) }), [])
      /* Follow the panel's non-Git mode live: "Session History" with the clock
         glyph while the workspace has no checkout, back to the original Git
         title and commit glyph once a rescan finds one. */
      const standalone = standaloneStore.has(scope.sessionId, scope.cwd) === true
      const title = standalone === true
        ? props.t('checkpoints.standaloneTitle')
        : (tab === null || tab === undefined || typeof tab.title !== 'string'
          ? props.t('title')
          : tab.title)
      return E(Fragment, null, E('span', { className: 'board-tab-title-icon' },
        standalone === true
          ? E(Icon, { name: 'recent', size: 16 })
          : E(Icon, { name: 'commit', size: 16 })), title)
    }

    /* The preview tab's chip title: the diff glyph marks what the tab is for,
       instead of repeating the panel's commit glyph. */
    function NativePreviewTitle(props) {
      const info = typeof props.useTabInfo === 'function' ? props.useTabInfo() : null
      const tab = info === null || info === undefined ? null : info.tab
      const title = tab === null || tab === undefined || typeof tab.title !== 'string'
        ? props.t('preview.title')
        : tab.title
      return E(Fragment, null, E('span', { className: 'board-tab-title-icon' }, E(Icon, { name: 'diff', size: 16 })), title)
    }

    /* The native preview tab's body (external diff preview): shows exactly one
       diff — whatever the store holds — fetched fresh from the host route on
       every seed. The seed carries cwd + repoRoot so a multi-root workspace
       lands on the right repository (the route requires cwd; repoRoot skips
       the rev-parse). Rendered through the SAME LineDiff the inline pane's
       DiffBody uses, so the header tool set (split / wrap / open file) and
       the binary/empty states are identical on both surfaces. */
    function NativePreviewPanel(props) {
      const t = props.t
      const [seed, setSeed] = useState(() => previewStore.seed)
      useEffect(() => previewStore.subscribe(() => { setSeed(previewStore.seed) }), [])
      const seedKey = seed === null
        ? ''
        : (seed.hash !== undefined && seed.hash !== null
          ? 'c:' + String(seed.hash) + ':' + String(seed.path !== undefined && seed.path !== null ? seed.path : '')
          : 'w:' + String(seed.staged === true) + ':' + String(seed.untracked === true) + ':' + String(seed.path))
      const [state, setState] = useState({ loading: false, patch: '', error: null })
      const [refreshTick, setRefreshTick] = useState(0)
      const [copied, setCopied] = useState(false)
      const copyTimer = useRef(null)
      useEffect(() => () => { if (copyTimer.current !== null) clearTimeout(copyTimer.current) }, [])
      useEffect(() => {
        if (seed === null) return undefined
        let alive = true
        setState({ loading: true, patch: '', error: null })
        void (async () => {
          try {
            const payload = { cwd: seed.cwd }
            if (seed.repoRoot !== undefined && seed.repoRoot !== null && seed.repoRoot !== '') payload.repoRoot = seed.repoRoot
            if (seed.hash !== undefined && seed.hash !== null && seed.hash !== '') {
              payload.hash = seed.hash
              /* hash+path rides `git show <hash> -- <path>` (host-supported
                 since the route exists): the preview follows the exact file
                 the user clicked instead of the commit's first file. */
              if (seed.path !== undefined && seed.path !== null && seed.path !== '') payload.path = seed.path
            } else {
              payload.path = seed.path; payload.staged = seed.staged === true
              /* untracked files never ride `git diff -- path` (no index entry):
                 the host switches to a --no-index /dev/null new-file patch. */
              if (seed.untracked === true) payload.untracked = true
            }
            const data = await request('diff', payload)
            if (alive === true) setState({ loading: false, patch: data === undefined || data === null || typeof data.patch !== 'string' ? '' : data.patch, error: null })
          } catch (error) {
            if (alive === true) setState({ loading: false, patch: '', error: error instanceof Error ? error.message : String(error) })
          }
        })()
        return () => { alive = false }
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [seedKey, refreshTick])
      const title = seed === null
        ? ''
        : (seed.hash !== undefined && seed.hash !== null
          ? String(seed.hash).slice(0, 7) + (seed.subject ? ' ' + seed.subject : '')
          : String(seed.path))
      /* Header controls mirror the base's own diff tab: a refresh button
         (worktree diffs change under staging/discard), plus a copy button —
         the official card's toolbar already covers wrap/copy inside the body;
         these two act on the WHOLE preview. */
      const copyPatch = () => {
        try {
          void navigator.clipboard.writeText(state.patch).then(() => {
            setCopied(true)
            if (copyTimer.current !== null) clearTimeout(copyTimer.current)
            copyTimer.current = setTimeout(() => { setCopied(false); copyTimer.current = null }, 1600)
          })
        } catch (error) { void error }
      }
      /* Hand the file to the HOST'S own file preview (ReadBlock chrome: path
         banner, line numbers, syntax colors) — the official openResource
         channel, the same one every @-mention file click rides. The diff stays
         the place to read the CHANGE; this jumps to the whole file with the
         product's line-numbered reader. Address grammar (workspace-path):
         `dsh-resource://file/session/<sessionId>/<per-segment encoded rel>`. */
      const openInFilePreview = () => {
        if (seed === null || seed.path === undefined || seed.path === null || seed.path === '') return
        let sidebarRight = undefined
        try { sidebarRight = props.ctx === undefined || props.ctx === null ? undefined : props.ctx.get('sidebarRight') } catch (error) { void error }
        try {
          if (sidebarRight !== undefined && sidebarRight !== null && typeof sidebarRight.openResource === 'function') {
            sidebarRight.openResource(filePreviewAddress(seed.sessionId, seed.path))
            return
          }
        } catch (error) { void error }
        /* No host file-preview channel (the native seat always has one; a base
           that only ships better-sidebar may not): the same file opens as an
           editor tab instead of the click dying silently — that silent no-op
           is exactly what issue #28 reported. */
        const dock = fileDockOf(props.ctx)
        if (dock === null) return
        try { dock.openFile({ sessionId: seed.sessionId, cwd: seed.cwd }, absolutePathOf(seed.repoRoot, seed.path)) } catch (error) { void error }
      }
      return E('div', { className: 'board-preview-root' },
        E('div', { className: 'board-preview-head' },
          E('span', { className: 'board-preview-title', title: title }, title === '' ? t('preview.title') : title),
          seed === null ? null : E('div', { className: 'board-preview-actions' },
            E('button', { type: 'button', className: 'board-preview-btn', 'aria-label': t('diff.copy'), title: t('diff.copy'), onClick: copyPatch },
              E(Icon, { name: copied === true ? 'check' : 'copy', size: 13 })),
            E('button', { type: 'button', className: 'board-preview-btn', 'aria-label': t('toolbar.refresh'), title: t('toolbar.refresh'), onClick: () => { setRefreshTick((n) => n + 1) } },
              E(Icon, { name: 'refresh', size: 13 })))),
        seed === null
          ? E('div', { className: 'board-preview-body' }, E('div', { className: 'board-empty' }, t('preview.hint')))
          : state.error !== null
            ? E('div', { className: 'board-preview-body' }, E('div', { className: 'board-empty' }, state.error))
            : E('div', { className: 'board-preview-body' }, E(RenderBoundary, { message: t('preview.boundary') }, E(LineDiff, {
                patch: state.patch,
                loading: state.loading,
                t: t,
                /* worktree seeds carry the file path: the review's open-file
                   tool jumps to the host's whole-file preview. */
                onOpenFile: seed.path !== undefined && seed.path !== null && seed.path !== '' ? openInFilePreview : undefined,
              }))))
    }

    /* ---- icon tooltips ----
       Every icon action already carries its name in `title` (the rail adds the
       disabled reason; the toolbar / mini / pill buttons carry the action
       verb). Native title bubbles are the wrong surface for this product: the
       bottom workbench is a dense horizontal strip, the bubble needs a full
       second of rest, it is drawn in the browser's own styling, and over a
       DISABLED rail button it never appears at all. Draw one themed card
       instead, shared by every seat (panel, composer pill, diff preview) and
       hung off <body> — see the `.board-tip` note in CSS for why it can't live
       inside the panel. The card mirrors the anchor's own `title`, which is
       removed while the card is up so the native bubble never doubles it. */
    const TIP_ID = 'dsh-git-board-tip'
    const TIP_DELAY_MS = 120
    const TIP_GAP = 6
    /* Only this plugin's own surfaces explain themselves. `.board-root` is the
       panel (native and better-sidebar seats alike), `.board-cs-root` the
       composer status pill, `.board-preview-root` the external diff seat. */
    const TIP_ROOTS = '.board-root, .board-cs-root, .board-preview-root, .board-rw-action'

    function installHoverTips() {
      /* The SSR self-check drives apply() with a minimal document stub: it has
         no body, no id lookup and no event targets. Those environments get the
         no-op installer rather than a throw during plugin activation. */
      if (typeof document === 'undefined' || document.body == null
        || typeof document.createElement !== 'function'
        || typeof document.getElementById !== 'function'
        || typeof document.addEventListener !== 'function'
        || typeof window === 'undefined'
        || typeof window.addEventListener !== 'function') return () => {}
      /* HMR / re-apply: never stack two cards (or two listener sets on one). */
      const stale = document.getElementById(TIP_ID)
      if (stale !== null) stale.remove()
      const card = document.createElement('div')
      card.id = TIP_ID
      card.className = 'board-tip'
      card.setAttribute('data-dsh-git-board', '')
      card.setAttribute('role', 'tooltip')
      card.setAttribute('aria-hidden', 'true')
      document.body.appendChild(card)

      /* `anchor` is the button the pointer is on (or about to rest on, while
         `timer` runs); `shown` is the one whose title the card has taken. */
      let anchor = null
      let shown = null
      let takenTitle = null
      let timer = null

      const restore = () => {
        if (shown === null) return
        /* React may have rewritten the attribute while the card was up (toggle
           buttons swap their copy): only put the taken text back when nothing
           else has claimed the slot, so a fresh label is never clobbered. */
        try {
          if (shown.getAttribute('title') === null && takenTitle !== null) shown.setAttribute('title', takenTitle)
        } catch (error) { void error }
        shown = null
        takenTitle = null
      }

      const hide = () => {
        if (timer !== null) { clearTimeout(timer); timer = null }
        anchor = null
        restore()
        card.removeAttribute('data-show')
        card.setAttribute('aria-hidden', 'true')
        card.textContent = ''
      }

      /* Viewport coordinates on a body child: no panel containment to fight. */
      const place = () => {
        const rect = anchor.getBoundingClientRect()
        const width = card.offsetWidth
        const height = card.offsetHeight
        const viewportW = window.innerWidth || document.documentElement.clientWidth || 0
        const viewportH = window.innerHeight || document.documentElement.clientHeight || 0
        /* The vertical action rail is a 24px column on the panel's left edge:
           a card under an icon there would cover the icons below it, so this one
           sits to its right and follows the row. (The horizontal rail uses
           `.board-rail-row`, so the `closest` query only matches the vertical
           seat — top rows keep the below-the-button placement.) */
        if (anchor.closest('.board-rail') !== null) {
          let left = rect.left + rect.width + TIP_GAP
          if (left + width > viewportW - 4) left = rect.left - TIP_GAP - width
          if (left < 4) left = 4
          let top = rect.top + (rect.height - height) / 2
          if (top + height > viewportH - 4) top = viewportH - height - 4
          if (top < 4) top = 4
          card.style.left = Math.round(left) + 'px'
          card.style.top = Math.round(top) + 'px'
          return
        }
        /* Below the anchor; flip above when the bottom edge would clip. */
        let top = rect.bottom + TIP_GAP
        if (top + height > viewportH - 4) top = rect.top - height - TIP_GAP
        if (top < 4) top = 4
        let left = rect.left + (rect.width - width) / 2
        if (left + width > viewportW - 4) left = viewportW - width - 4
        if (left < 4) left = 4
        card.style.left = Math.round(left) + 'px'
        card.style.top = Math.round(top) + 'px'
      }

      const reveal = () => {
        timer = null
        if (anchor === null) return
        const label = anchor.getAttribute('title')
        if (label === null || label === '') { hide(); return }
        takenTitle = label
        try { anchor.removeAttribute('title') } catch (error) { void error }
        shown = anchor
        card.textContent = label
        card.setAttribute('data-show', 'true')
        card.removeAttribute('aria-hidden')
        place()
      }

      /* Whatever sits under the pointer, not whatever received the event: a
         disabled button still hit-tests (rail icons), and the SVG glyph inside
         the button is usually the element under the cursor. `closest` walks up
         to the button. The label is read here, but the anchor's own copy is
         already taken while its card is up — so the shown button answers from
         the saved text, otherwise it would stop counting as a candidate the
         moment the card opened. */
      const buttonAt = (x, y) => {
        if (typeof document.elementFromPoint !== 'function') return null
        let hit = null
        try { hit = document.elementFromPoint(x, y) } catch (error) { void error; return null }
        if (hit === null || hit === undefined || typeof hit.closest !== 'function') return null
        if (hit.closest(TIP_ROOTS) === null) return null
        return hit.closest('button, [role="button"]')
      }

      const labelOf = (button) => {
        if (button === shown) return takenTitle
        const label = button.getAttribute('title')
        return label === null || label === '' ? null : label
      }

      let moveFrame = 0
      let pendingX = 0
      let pendingY = 0
      const flushPointerMove = () => {
        moveFrame = 0
        const button = buttonAt(pendingX, pendingY)
        if (button === null || labelOf(button) === null) {
          if (anchor !== null || timer !== null || shown !== null) hide()
          return
        }
        if (button === anchor) return
        /* Another button: the old card (and the title it took) goes now, the
           new one waits out the grace period — sweeping the rail must not
           flash a card per icon. */
        if (timer !== null) { clearTimeout(timer); timer = null }
        restore()
        card.removeAttribute('data-show')
        anchor = button
        timer = setTimeout(reveal, TIP_DELAY_MS)
      }

      const onPointerMove = (event) => {
        if (event !== null && event !== undefined && event.pointerType === 'touch') return
        /* A drag is not a hover: reordering rail actions, dragging a divider or
           selecting rows all sweep across buttons with a pressed pointer, and
           no card should pop up under the drag. */
        if (event !== null && event !== undefined && typeof event.buttons === 'number' && event.buttons !== 0) {
          if (anchor !== null || timer !== null || shown !== null) hide()
          return
        }
        /* Fast exit outside this plugin's roots: avoid document.elementFromPoint
           hit-testing on every pointermove across the rest of the application. */
        const target = event !== null && event !== undefined ? event.target : null
        if (target === null || target === undefined || typeof target.closest !== 'function' || target.closest(TIP_ROOTS) === null) {
          if (anchor !== null || timer !== null || shown !== null) hide()
          return
        }
        pendingX = event.clientX
        pendingY = event.clientY
        if (moveFrame === 0) {
          if (typeof requestAnimationFrame === 'function') moveFrame = requestAnimationFrame(flushPointerMove)
          else flushPointerMove()
        }
      }

      document.addEventListener('pointermove', onPointerMove, { passive: true })
      document.addEventListener('pointerdown', hide, true)
      document.addEventListener('pointerleave', hide)
      document.addEventListener('wheel', hide, { passive: true, capture: true })
      /* Scroll and resize move the anchor under a card that cannot follow it:
         the card would lie about where the button is. Drop it and let the next
         pointer move re-open it. */
      window.addEventListener('scroll', hide, true)
      window.addEventListener('resize', hide)
      window.addEventListener('blur', hide)

      return () => {
        if (moveFrame !== 0 && typeof cancelAnimationFrame === 'function') { cancelAnimationFrame(moveFrame); moveFrame = 0 }
        hide()
        document.removeEventListener('pointermove', onPointerMove)
        document.removeEventListener('pointerdown', hide, true)
        document.removeEventListener('pointerleave', hide)
        document.removeEventListener('wheel', hide, { capture: true })
        window.removeEventListener('scroll', hide, true)
        window.removeEventListener('resize', hide)
        window.removeEventListener('blur', hide)
        card.remove()
      }
    }

    /* ---- rollback to this point ----
       The per-message action rides the host's official user-actions list slot;
       the guard in the composer row fetches persisted hidden turns after a
       reload. Rows are hidden by turn on the rendered flow only; the durable
       session surface cut lives in the host session log. */
    const ROLLBACK_HIDDEN_ATTR = 'data-board-rewound'
    const ROLLBACK_POINT_SLOT_ID = 'dsh-git-board:rollback-point'
    const ROLLBACK_VISIBILITY_SLOT_ID = 'dsh-git-board:rollback-visibility'
    const rollbackHidden = { activeSessionId: '', turns: new Map(), ranges: new Map(), hasHiddenInDom: false }

    function normalizeHiddenTurns(value) {
      const out = new Set()
      if (Array.isArray(value) === false) return out
      for (const item of value) {
        const turn = Number(item)
        if (Number.isSafeInteger(turn) && turn >= 0) out.add(turn)
      }
      return out
    }

    function normalizeHiddenRanges(value) {
      const out = []
      if (Array.isArray(value) === false) return out
      for (const pair of value) {
        if (Array.isArray(pair) === false || pair.length < 2) continue
        const start = Number(pair[0])
        const end = Number(pair[1])
        if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end >= start) out.push([start, end])
      }
      return out
    }

    function isTurnHidden(turn, set, ranges) {
      if (set !== null && set.has(turn)) return true
      if (ranges !== null) {
        for (let i = 0; i < ranges.length; i += 1) {
          if (turn >= ranges[i][0] && turn <= ranges[i][1]) return true
        }
      }
      return false
    }

    function applyRewoundVisibility() {
      if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return
      const active = rollbackHidden.activeSessionId
      const set = active === '' ? null : (rollbackHidden.turns.get(active) || null)
      const ranges = active === '' ? null : (rollbackHidden.ranges.get(active) || null)
      const hasRules = (set !== null && set.size > 0) || (ranges !== null && ranges.length > 0)
      if (!hasRules && !rollbackHidden.hasHiddenInDom) return
      let anyHidden = false
      for (const row of document.querySelectorAll('[data-chat-flow] [data-chat-turn]')) {
        const raw = row.getAttribute('data-chat-turn')
        const turn = raw === null ? NaN : Number(raw)
        if (hasRules && Number.isSafeInteger(turn) && isTurnHidden(turn, set, ranges)) {
          if (row.getAttribute(ROLLBACK_HIDDEN_ATTR) !== '1') row.setAttribute(ROLLBACK_HIDDEN_ATTR, '1')
          anyHidden = true
        } else if (row.hasAttribute(ROLLBACK_HIDDEN_ATTR)) {
          row.removeAttribute(ROLLBACK_HIDDEN_ATTR)
        }
      }
      rollbackHidden.hasHiddenInDom = anyHidden
    }

    function setRollbackHiddenRanges(sessionId, ranges) {
      rollbackHidden.activeSessionId = sessionId
      rollbackHidden.ranges.delete(sessionId)
      rollbackHidden.ranges.set(sessionId, normalizeHiddenRanges(ranges))
      while (rollbackHidden.ranges.size > 64) rollbackHidden.ranges.delete(rollbackHidden.ranges.keys().next().value)
      applyRewoundVisibility()
    }

    function setRollbackHiddenTurns(sessionId, turns) {
      rollbackHidden.activeSessionId = sessionId
      rollbackHidden.turns.delete(sessionId)
      rollbackHidden.turns.set(sessionId, normalizeHiddenTurns(turns))
      while (rollbackHidden.turns.size > 64) rollbackHidden.turns.delete(rollbackHidden.turns.keys().next().value)
      applyRewoundVisibility()
    }

    function installRollbackVisibility() {
      if (typeof document === 'undefined' || document.body == null
        || typeof MutationObserver !== 'function') return () => {}
      let pending = false
      let observedTarget = null
      const attach = () => {
        const flow = typeof document.querySelector === 'function' ? document.querySelector('[data-chat-flow]') : null
        const target = flow !== null && flow !== undefined ? flow : document.body
        if (target === observedTarget) return
        observer.disconnect()
        observedTarget = target
        observer.observe(target, { childList: true, subtree: true })
      }
      const schedule = () => {
        if (observedTarget !== null && observedTarget !== document.body && observedTarget.isConnected === false) {
          attach()
        }
        const active = rollbackHidden.activeSessionId
        const set = active === '' ? null : (rollbackHidden.turns.get(active) || null)
        const ranges = active === '' ? null : (rollbackHidden.ranges.get(active) || null)
        const hasRules = (set !== null && set.size > 0) || (ranges !== null && ranges.length > 0)
        if (!hasRules && !rollbackHidden.hasHiddenInDom) {
          if (observedTarget === document.body) attach()
          return
        }
        if (pending === true) return
        pending = true
        const flush = () => {
          pending = false
          if (observedTarget === document.body) attach()
          applyRewoundVisibility()
        }
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(flush)
        else setTimeout(flush, 0)
      }
      const observer = new MutationObserver(schedule)
      attach()
      applyRewoundVisibility()
      return () => { observer.disconnect(); observedTarget = null }
    }

    function fillComposerDraft(ctx, sessionId, text) {
      const target = composerTargetOf(ctx, sessionId)
      if (target === null) return false
      try {
        target.input.setDraft(typeof text === 'string' ? text : '')
        if (typeof target.input.focus === 'function') target.input.focus()
        return true
      } catch (error) { void error; return false }
    }

    function RollbackPointAction(props) {
      const ctx = props.ctx
      const t = props.t
      const sessionId = typeof props.sessionId === 'string' && props.sessionId !== '' ? props.sessionId : 'default'
      const messageId = typeof props.messageId === 'string' ? props.messageId : ''
      const [confirming, setConfirming] = useState(false)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const run = useCallback(async () => {
        if (busy === true || messageId === '') return
        setBusy(true)
        setError('')
        try {
          const result = await request('rollbackToPoint', { sessionId: sessionId, messageId: messageId })
          if (result !== null && typeof result === 'object') {
            const hidden = Array.isArray(result.hiddenTurns) ? result.hiddenTurns : []
            const ranges = Array.isArray(result.hiddenRanges) ? result.hiddenRanges : []
            setRollbackHiddenRanges(sessionId, ranges)
            setRollbackHiddenTurns(sessionId, hidden)
            fillComposerDraft(ctx, sessionId, typeof result.text === 'string' ? result.text : '')
          }
          setConfirming(false)
        } catch (caught) {
          const message = caught !== null && caught !== undefined && typeof caught.message === 'string' && caught.message !== ''
            ? caught.message : String(caught)
          setError(message)
        } finally {
          setBusy(false)
        }
      }, [busy, ctx, messageId, sessionId])
      if (messageId === '') return null
      const label = t('rollback.toPoint')
      const button = E('button', {
        type: 'button',
        className: 'board-rw-point',
        title: label,
        'aria-label': label,
        'data-rollback-point': '',
        disabled: busy === true,
        onClick: (event) => {
          if (event !== null && event !== undefined && typeof event.stopPropagation === 'function') event.stopPropagation()
          setError('')
          setConfirming((value) => !value)
        },
      }, E(Icon, { name: 'undo', size: 14 }))
      const wrapped = SeedTooltip === null
        ? button
        : E(SeedTooltip, { label: label, side: 'bottom', delayMs: 400 }, button)
      return E('span', { className: 'board-rw-action', 'data-rollback-action': '' },
        wrapped,
        confirming === true ? E('div', {
          className: 'board-rw-confirm', role: 'dialog', 'aria-label': label, 'data-rollback-confirm': '',
        },
        E('div', { className: 'board-rw-confirm-title' }, t('rollback.confirm')),
        E('div', { className: 'board-rw-confirm-detail' }, t('rollback.confirmDetail')),
        error === '' ? null : E('div', { className: 'board-rw-error', role: 'alert' }, t('rollback.failed') + error),
        E('div', { className: 'board-rw-confirm-actions' },
          E('button', {
            type: 'button', className: 'board-rw-cancel', disabled: busy === true,
            onClick: (event) => {
              if (event !== null && event !== undefined && typeof event.stopPropagation === 'function') event.stopPropagation()
              setConfirming(false)
              setError('')
            },
          }, t('rollback.cancel')),
          E('button', {
            type: 'button', className: 'board-rw-confirm-ok', disabled: busy === true,
            onClick: (event) => {
              if (event !== null && event !== undefined && typeof event.stopPropagation === 'function') event.stopPropagation()
              void run()
            },
          }, busy === true ? t('rollback.busy') : t('rollback.confirmOk')),
        )) : null,
      )
    }

    function RollbackVisibilityGuard(props) {
      const ctx = props.ctx
      const sessionId = typeof props.sessionId === 'string' && props.sessionId !== '' ? props.sessionId : 'default'
      useEffect(() => {
        if (sessionId === 'default') return undefined
        let alive = true
        request('rollbackStatus', { sessionId: sessionId }).then((data) => {
          if (alive !== true) return
          const hidden = data !== null && typeof data === 'object' && Array.isArray(data.hiddenTurns) ? data.hiddenTurns : []
          const ranges = data !== null && typeof data === 'object' && Array.isArray(data.hiddenRanges) ? data.hiddenRanges : []
          setRollbackHiddenRanges(sessionId, ranges)
          setRollbackHiddenTurns(sessionId, hidden)
        }).catch(() => {})
        return () => { alive = false }
      }, [ctx, sessionId])
      return null
    }

    function apply(ctx) {
      runtimeCtx = ctx
      const style = document.createElement('style')
      style.setAttribute('data-dsh-git-board', '')
      style.textContent = CSS
      document.head.appendChild(style)
      ctx.effect(() => () => { style.remove() }, 'dsh-git-board: panel styles')

      /* Icon affordances explain themselves on hover wherever this plugin
         draws one — the panel in any seat, the composer pill, the diff
         preview. One document-level card covers them all. */
      ctx.effect(() => installHoverTips(), 'dsh-git-board: icon tooltips')
      ctx.effect(() => installRollbackVisibility(), 'dsh-git-board: rollback visibility')

      const t = translatorOf(ctx)

      /* DSH's own locale registry: bind this plugin's namespace so host-side
         consumers read exactly the copy the panel does. Every shipped
         dictionary rides this one call; a missing service (standalone
         compositions) simply means the panel is the only reader. */
      const localeService = ctx.get('locale')
      if (localeService !== undefined && typeof localeService.register === 'function') {
        ctx.effect(
          () => localeService.register(LOCALE_NS, Object.assign({ zh: ZH, en: EN }, LOCALES)),
          'dsh-git-board: locale dictionaries',
        )
      }

      /* Two doors, one panel. dsh-better-sidebar also carries the bottom
         workbench, so wherever it is loaded it stays the host; the native
         right-sidebar seats are the fallback for a host running this plugin on
         its own — registering both would draw the same panel twice in one
         column, so a late-arriving better-sidebar takes the native one down. */
      let nativeFiber = null
      let hostedByBetterSidebar = false

      /* WAIT for both native seats instead of probing with ctx.get(): on a
         host without better-sidebar this apply can run BEFORE ui-sidebar-right
         provides the registry, and the old synchronous probe returned
         silently — the native seats were then never registered (reproduced
         on a clean instance and on the desktop app: the right sidebar showed
         no Git card and the console stayed empty). ctx.inject() retries the
         registration the moment the services appear. */
      const hostNatively = () => {
        if (nativeFiber !== null) return
        nativeFiber = ctx.inject(['sidebarRightTabs', 'slots'], (nativeCtx) => {
          const tabs = nativeCtx.get('sidebarRightTabs')
          const slots = nativeCtx.get('slots')
          if (tabs === undefined || typeof tabs.register !== 'function') return
          if (slots === undefined || typeof slots.inject !== 'function') return
          nativeCtx.effect(() => {
            const offType = tabs.register({
              id: NATIVE_ID,
              kind: NATIVE_KIND,
              title: () => t('title'),
              guide: [{
                id: 'git',
                order: 21,
                title: () => t('title'),
                description: () => t('description'),
                icon: (iconProps) => E(Icon, {
                  name: 'commit',
                  size: iconProps === undefined || iconProps.size === undefined ? 16 : iconProps.size,
                }),
              }],
            })
            const offBody = slots.inject('sidebar.right.pane.tab', () => slots.register(
              { name: 'sidebar.right.pane.tab', key: NATIVE_ID },
              (tabProps) => E(NativePanel, Object.assign({}, tabProps, { t: t, ctx: ctx })),
            ))
            const offTitle = slots.inject('sidebar.right.pane.tab.title', () => slots.register(
              { name: 'sidebar.right.pane.tab.title', key: NATIVE_ID },
              (tabProps) => E(NativeTitle, Object.assign({}, tabProps, { t: t })),
            ))
            /* The preview type has NO guide entry on purpose (start-page
               destinations are the main panel's job): it exists to receive the
               openTab this plugin fires when a diff verb runs without a
               better-sidebar to hand off to. Omitting `guide` is the registry's
               documented way to stay off the guide page. */
            const offPreviewType = tabs.register({
              id: NATIVE_PREVIEW_ID,
              kind: NATIVE_PREVIEW_KIND,
              title: () => t('preview.title'),
              keepMounted: true,
            })
            const offPreviewBody = slots.inject('sidebar.right.pane.tab', () => slots.register(
              { name: 'sidebar.right.pane.tab', key: NATIVE_PREVIEW_ID },
              (tabProps) => E(NativePreviewPanel, Object.assign({}, tabProps, { t: t, ctx: ctx })),
            ))
            const offPreviewTitle = slots.inject('sidebar.right.pane.tab.title', () => slots.register(
              { name: 'sidebar.right.pane.tab.title', key: NATIVE_PREVIEW_ID },
              (tabProps) => E(NativePreviewTitle, Object.assign({}, tabProps, { t: t })),
            ))
            return () => {
              try { offPreviewTitle() } catch (error) { void error }
              try { offPreviewBody() } catch (error) { void error }
              try { offPreviewType() } catch (error) { void error }
              try { offTitle() } catch (error) { void error }
              try { offBody() } catch (error) { void error }
              try { offType() } catch (error) { void error }
            }
          }, 'dsh-git-board: native right-sidebar seats')
        })
      }

      const takeNativeDown = () => {
        if (nativeFiber === null) return
        const fiber = nativeFiber
        nativeFiber = null
        void Promise.resolve(fiber.dispose()).catch((error) => { void error })
      }

      ctx.inject(['betterSidebar'], (tabCtx) => {
        const betterSidebar = tabCtx.get('betterSidebar')
        if (betterSidebar === undefined || typeof betterSidebar.registerTab !== 'function') return
        hostedByBetterSidebar = true
        takeNativeDown()
        tabCtx.effect(() => {
          const offTab = betterSidebar.registerTab({
            id: TAB_ID,
            title: () => t('title'),
            description: () => t('description'),
            icon: (size) => E(Icon, { name: 'commit', size: size === undefined ? 16 : size }),
            order: 21,
            single: true,
            component: (tabProps) => E(LocaleLive, {
              ctx: ctx,
              scope: tabProps.scope,
              t: t,
              visible: tabProps.visible,
              /* The base's own diff-tab hand-off (OpenTabSeed type 'diff').
                 Where the diff tab lands — bottom workbench vs right column —
                 is the base's store decision, made where the click happened:
                 exactly the "preview beside this panel" behavior the seat
                 should have. Absent on an older base; previewDiff falls back
                 to the service openTab, then to the inline pane. */
              openDiffExternal: typeof tabProps.onOpenDiff === 'function' ? tabProps.onOpenDiff : undefined,
            }),
          })
          /* The base can go away at RUNTIME (disabled in the plugin panel, or
             uninstalled): cordis unloads this effect when the service
             disappears, and the panel must fall back to the native
             right-sidebar seats instead of vanishing with the base. The
             same inject re-fires when the service returns, and the
             callback above takes the native seats down again. */
          return () => {
            try { offTab() } catch (error) { void error }
            hostedByBetterSidebar = false
            hostNatively()
          }
        }, 'dsh-git-board: Git tab')
      })

      /* ctx.inject runs its callback straight away when the service is already
         there, so only a host without better-sidebar reaches the native seats. */
      if (!hostedByBetterSidebar) hostNatively()

      /* ---- door 3: the conversation-area view tab (issue #8) ---- */
      /* A third seat beside 对话/轨迹, registered into ui-conversation's
         `conversation.view` slot (the same contract dsh-context rides). It is
         ON by default and follows the plugin settings card's switch (row
         Config field `conversationTab`) live — no reload. Hosts without the
         row Config keep the tab: there is no editor surface there to turn it
         off with, and the card says as much for the rail already. The seat
         rides `slots` (already a declared inject), so a host without
         ui-conversation simply never mounts it — nothing throws. */
      const conversationTabEnabled = () => {
        const ready = railFormReady()
        if (ready === null) return true
        const value = ready.value !== null && typeof ready.value === 'object' ? ready.value.conversationTab : undefined
        return value !== false
      }
      ctx.inject(['slots'], (viewCtx) => {
        const slots = viewCtx.get('slots')
        if (slots === undefined || slots === null || typeof slots.inject !== 'function') return
        viewCtx.effect(() => {
          let offView = null
          const view = (viewProps) => E(ConversationPanel, Object.assign({}, viewProps, { t: t, ctx: ctx }))
          const sync = () => {
            const enabled = conversationTabEnabled()
            if (enabled === true && offView === null) {
              try {
                /* Deliberately no `accepts`: alpha.3 opens a view for a
                   tool-call/request focus only when the definition claims that
                   kind. This seat renders the Git workspace, not the timeline,
                   so claiming a focus kind would yank the user to a Git tab
                   that cannot show the thing they clicked. */
                offView = slots.inject('conversation.view', () => slots.register(
                  { name: 'conversation.view', id: CONVERSATION_VIEW_ID, order: 30, locale: LOCALE_NS, label: () => t('title') },
                  view,
                ))
              } catch (error) {
                /* A late re-registration can lose a race with the previous
                   entry's asynchronous disposal (same keyed cell, same
                   priority): better one missed re-registration — the next
                   config change or reload retries — than a sync that throws
                   inside every rail-config notification. */
                console.warn('[dsh-git-board] conversation seat registration failed: ' + String(error && error.message ? error.message : error))
              }
            } else if (enabled !== true && offView !== null) {
              try { offView() } catch (error) { void error }
              offView = null
            }
          }
          sync()
          const unsubscribe = subscribeRailConfig(sync)
          return () => {
            unsubscribe()
            if (offView !== null) {
              try { offView() } catch (error) { void error }
              offView = null
            }
          }
        }, 'dsh-git-board: conversation view tab')
      })

      /* ---- door 4: the composer status pill (issue: status in the input bar) ---- */
      /* A tiny repo/branch/change readout inside the host composer's tool row,
         in the 'conversation.input.left' gap right of the permission chip. It
         shares the first-paint cache's read paths (read-only routes only) and
         syncs repository/branch selection with the panel through the module
         store above. The slot is a plain list; a host without ui-conversation
         never mounts it and nothing throws. */
      ctx.inject(['slots'], (pillCtx) => {
        const pillSlots = pillCtx.get('slots')
        if (pillSlots === undefined || pillSlots === null || typeof pillSlots.inject !== 'function') return
        pillCtx.effect(() => {
          const offPill = pillSlots.inject('conversation.input.left', () => pillSlots.register(
            { name: 'conversation.input.left', id: 'dsh-git-board:status', order: 20, locale: LOCALE_NS },
            (pillProps) => E(ComposerGitStatus, Object.assign({}, pillProps, { t: t, ctx: ctx })),
          ))
          return () => {
            try { offPill() } catch (error) { void error }
          }
        }, 'dsh-git-board: composer status pill')
      })

      /* ---- per-message undo-to-this-point action + persisted hide guard ---- */
      ctx.inject(['slots'], (rollbackCtx) => {
        const rollbackSlots = rollbackCtx.get('slots')
        if (rollbackSlots === undefined || rollbackSlots === null || typeof rollbackSlots.inject !== 'function') return
        rollbackCtx.effect(() => {
          const offAction = rollbackSlots.inject('conversation.chat.user-actions', () => rollbackSlots.register(
            { name: 'conversation.chat.user-actions', id: ROLLBACK_POINT_SLOT_ID, order: 20, locale: LOCALE_NS },
            (pointProps) => E(RollbackPointAction, Object.assign({}, pointProps, { t: t, ctx: ctx })),
          ))
          const offGuard = rollbackSlots.inject('conversation.input.left', () => rollbackSlots.register(
            { name: 'conversation.input.left', id: ROLLBACK_VISIBILITY_SLOT_ID, order: 21, locale: LOCALE_NS },
            (guardProps) => E(RollbackVisibilityGuard, Object.assign({}, guardProps, { ctx: ctx })),
          ))
          return () => {
            try { offGuard() } catch (error) { void error }
            try { offAction() } catch (error) { void error }
          }
        }, 'dsh-git-board: rollback point action')
      })

      /* ---- session-switch prewarm ---- */
      /* Warm the first-paint cache the moment a workspace session becomes
         active — before any Git tab exists. ctx.inject keeps this optional:
         a host without the sessions service simply never arms it. */
      ctx.inject(['sessions'], (sessionCtx) => {
        const sessions = sessionCtx.get('sessions')
        if (sessions === undefined || sessions === null || sessions.list === undefined
          || sessions.list === null || typeof sessions.list.subscribe !== 'function'
          || typeof sessions.retainInfo !== 'function') return
        sessionCtx.effect(() => {
          /* Becoming the main view is a LOCAL retain event: the host's own
             ui-session subscribes retainInfo(id) per session for exactly this
             (a plain list subscription never fires on it). Mirror that shape —
             the list feeds membership, retainInfo per listed session feeds the
             main-view transitions. */
          const armed = new Map()
          const armAll = () => {
            let snapshot = null
            try { snapshot = sessions.list.getSnapshot() } catch (error) { void error; return }
            const ids = snapshot !== null && typeof snapshot === 'object' && Array.isArray(snapshot.ids) ? snapshot.ids : []
            const wanted = new Set(ids.map((id) => String(id)))
            for (const [id, dispose] of armed) {
              if (wanted.has(id) === true) continue
              armed.delete(id)
              try { dispose() } catch (error) { void error }
            }
            for (const raw of ids) {
              const id = String(raw)
              if (armed.has(id) === true) continue
              let info = null
              try { info = sessions.retainInfo(raw) } catch (error) { void error; continue }
              if (info === undefined || info === null || typeof info.subscribe !== 'function') continue
              armed.set(id, info.subscribe(() => { schedulePrewarm(ctx) }))
            }
          }
          const unsubscribe = sessions.list.subscribe(armAll)
          armAll()
          /* The page may already hold an active session (first load, or this
             plugin applied late): warm it without waiting for a switch. */
          schedulePrewarm(ctx)
          return () => {
            if (prewarmTimer !== null) { clearTimeout(prewarmTimer); prewarmTimer = null }
            prewarmGeneration += 1
            try { unsubscribe() } catch (error) { void error }
            for (const dispose of armed.values()) { try { dispose() } catch (error) { void error } }
            armed.clear()
          }
        }, 'dsh-git-board: session-switch prewarm')
      })

      /* ---- panel model picker: the official directories resolver ---- */
      /* ui-model-selection exposes the resolver as a CONTEXT PROPERTY, and
         cordis refuses bare property reads ("cannot get property … without
         inject") — the only legal consumer path is a declared inject. Soft:
         an older host without the service never fires this callback, the ref
         stays null and the picker hides itself (the AI-write button keeps its
         served-models fallback). Subscribers re-render the mounted pickers. */
      ctx.inject(['modelDirectories'], (mdCtx) => {
        const md = mdCtx.get('modelDirectories')
        if (md === undefined || md === null || typeof md.directoryFor !== 'function') return
        modelDirectoriesRef = md
        for (const notify of modelDirectorySubs) { try { notify() } catch (error) { void error } }
      })

      /* ---- settings: the row Config is the rail's source of truth ---- */
      /* dsh >= 0.1.7 serves a plugin's row Config to the browser through
         ctx.configForms; from then on the settings card and the rail read that one
         document (and the legacy localStorage value is migrated once). A host
         without the service never fires this callback: railForm stays null and the
         localStorage home + in-panel editor keep working there. */
      ctx.inject(['configForms'], (formCtx) => {
        const forms = formCtx.get('configForms')
        if (forms === undefined || forms === null || typeof forms.get !== 'function') return
        let form
        try { form = forms.get(RAIL_NS) } catch (error) { void error }
        if (form === undefined || form === null || typeof form.getSnapshot !== 'function') return
        formCtx.effect(() => {
          railForm = form
          migrateRailConfig(form)
          /* The row Config is still 'loading' at bind time, so the migration is
             attempted here AND on every notification until it lands — it is
             idempotent (marker-gated, re-entrancy-guarded) and only stamps the
             marker once the Host accepted the write. */
          const unsubscribe = typeof form.subscribe === 'function' ? form.subscribe(() => { notifyRailConfig(); migrateRailConfig(form) }) : undefined
          notifyRailConfig()
          return () => {
            railForm = null
            if (typeof unsubscribe === 'function') unsubscribe()
            notifyRailConfig()
          }
        }, 'dsh-git-board: row config')
      })

      /* The settings card, on the plugin detail page (plugins.bundle.config,
         keyed by the PACKAGE name; dsh >= 0.1.6-alpha.2). The legacy settings-list
         seat served pre-alpha.2 hosts only and is gone with the raised floor. The
         seat is optional — a host without the slots keeps whatever surface it has. */
      ctx.inject(['slots'], (slotCtx) => {
        const slots = slotCtx.get('slots')
        if (slots === undefined || slots === null || typeof slots.inject !== 'function') return
        slotCtx.effect(() => {
          const card = (cardProps) => E(RailSettingsCard, Object.assign({}, cardProps, { t: t }))
          const offBundle = slots.inject('plugins.bundle.config', () => slots.register(
            { name: 'plugins.bundle.config', key: SETTINGS_BUNDLE, locale: LOCALE_NS },
            card,
          ))
          const offSection = slots.inject('settings.section', () => slots.register(
            { name: 'settings.section', id: 'git-board', order: 34, label: () => t('title'), locale: LOCALE_NS },
            card,
          ))
          return () => {
            try { offBundle() } catch (error) { void error }
            try { offSection() } catch (error) { void error }
          }
        }, 'dsh-git-board: settings card')
      })
    }

    return { name: 'dsh-git-board', inject: [], apply }
  },
})
