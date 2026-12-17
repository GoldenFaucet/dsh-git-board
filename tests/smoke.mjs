/**
 * dsh-git-board — smoke test (file-level only: no Cordis runtime, no browser).
 *
 * Guards the invariants that would silently break the plugin at load time:
 * manifest/bookkeeping consistency, the no-build client wrapper, the baseline
 * require whitelist, and the argv-only git posture of the host half.
 */
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { WRITE_METHODS } from '../src/host/routes.js'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const read = (name) => readFileSync(join(root, name), 'utf8')
const exists = (name) => existsSync(join(root, name))

const pkg = JSON.parse(read('package.json'))
const manifest = JSON.parse(read('dsh.plugin.json'))
const hostFiles = [
  'src/index.js',
  ...readdirSync(join(root, 'src/host')).filter((name) => name.endsWith('.js')).sort().map((name) => 'src/host/' + name),
  ...readdirSync(join(root, 'src/host/rollback')).filter((name) => name.endsWith('.js')).sort().map((name) => 'src/host/rollback/' + name),
]
const host = hostFiles.map(read).join('\n')
const client = read('src/client.js')
const changelog = read('CHANGELOG.md')
const patch = read('cordis.patch.yml')

/** The dsh client baseline modules a no-build client half may require. */
const BASELINE = new Set([
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
])

test('release bookkeeping: package.json and dsh.plugin.json agree', () => {
  assert.equal(manifest.version, pkg.version)
  assert.equal(manifest.main, './' + pkg.main)
  assert.equal(pkg.name, 'dsh-git-board')
  assert.equal(manifest.id, 'dsh-external/dsh-git-board')
  assert.equal(pkg.license, 'MIT')
  assert.ok(exists('LICENSE'))
  // Package/id identifiers stay dsh-git-board; every visible title is the
  // Chinese display name so tabs read the same in every UI language.
  const displayTitle = 'Git 面板'
  assert.equal(JSON.parse(read('locale/zh.json')).meta.title, displayTitle)
  assert.equal(JSON.parse(read('locale/en.json')).meta.title, displayTitle)
  const runtimeTitles = [...client.matchAll(/^ +'title': '([^']+)',$/gm)].map((match) => match[1])
  assert.equal(runtimeTitles.length, 2, 'ZH, EN and every shipped locale expose one runtime title')
  assert.deepEqual([...new Set(runtimeTitles)], [displayTitle], 'every runtime dictionary uses the Chinese display title')
  for (const doc of ['CONTRIBUTING.md', 'SECURITY.md', 'CODE_OF_CONDUCT.md', 'docs/ARCHITECTURE.md', 'docs/ROLLBACK.md']) {
    assert.ok(exists(doc), 'open-source project document missing: ' + doc)
  }
})

test('every published entry exists on disk', () => {
  assert.ok(exists(pkg.main), 'host entry missing')
  assert.ok(exists('cordis.patch.yml'))
  for (const file of pkg.files) {
    if (file.includes('*')) continue
    assert.ok(exists(file), 'files[] entry missing: ' + file)
  }
  assert.equal(pkg.exports['.'], './' + pkg.main)
  assert.equal(pkg.exports['./client'], './src/client.js')
  // The Electron renderer has no loader-internal resolver, so client-module
  // discovery falls back to createRequire(baseUrl).resolve('<pkg>/package.json')
  // — which honours the exports map. Without this key the client half never
  // enters the boot graph and every host log stays green (v0.5.6, issue #2).
  assert.equal(pkg.exports['./package.json'], './package.json')
})

test('the dsh peer survives the runtime compatibility check', () => {
  // dsh 0.2.2-rc.1 is the floor of the two supported generations (v0.42.0
  // supports both 0.2.2-rc.5 and 0.3.0-rc.1 at runtime). The host reads
  // engines.dsh when it exists (packages/boot/app-boot/src/plugin-compatibility.ts)
  // and satisfies it with includePrerelease:true, so one open floor covers both.
  const peer = pkg.peerDependencies['@deepseek-ai/dsh']
  assert.equal(pkg.engines.dsh, '>=0.2.2-rc.1 <0.3.0-0 || >=0.3.0-rc.1 <0.4.0-0')
  assert.equal(peer, pkg.engines.dsh, 'the dsh peer must mirror engines.dsh exactly')
  assert.equal(manifest.engines?.dsh, pkg.engines.dsh, 'dsh.plugin.json engines.dsh must mirror package.json')
  assert.equal(pkg.engines.node, '>=24.9.0')
  assert.match(peer, />=0\.2\.2-rc\.1/, 'the 0.2 floor carries the rc tag')
  assert.match(peer, />=0\.3\.0-rc\.1/, 'the 0.3 branch explicitly accepts 0.3 prereleases under strict semver')
  // OPTIONAL removes the pnpm autoInstallPeers hazard: registry @deepseek-ai/dsh
  // releases are prereleases, which a plain range excludes before the host gate
  // ever runs (ERR_PNPM_NO_MATCHING_VERSION for the whole install).
  assert.equal(pkg.peerDependenciesMeta?.['@deepseek-ai/dsh']?.optional, true)
})

test('market screenshots declaration stays inside the repo and uses existing raster images', () => {
  const shots = JSON.parse(read('screenshots.json'))
  assert.ok(Array.isArray(shots), 'screenshots.json is a plain array of paths')
  assert.ok(shots.length >= 1 && shots.length <= 8, 'the marketplace accepts 1-8 screenshots')
  assert.equal(new Set(shots).size, shots.length, 'each screenshot is listed once')
  for (const shot of shots) {
    assert.equal(typeof shot, 'string')
    assert.match(shot, /^docs\/screenshots\/[a-z0-9-]+\.(?:png|jpe?g|webp)$/, 'use a repo-relative raster asset: ' + shot)
    assert.ok(!shot.startsWith('/') && !shot.includes('..') && !shot.includes('\\'), 'the path must stay inside the plugin directory')
    assert.ok(exists(shot), 'declared screenshot is missing: ' + shot)
    const bytes = readFileSync(join(root, shot))
    if (shot.endsWith('.png')) {
      assert.deepEqual([...bytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'PNG signature expected: ' + shot)
    }
  }
  assert.deepEqual(shots, ['docs/screenshots/workbench.png', 'docs/screenshots/conflict.png', 'docs/screenshots/overview.png'])
  const zh = read('README.md')
  assert.match(zh, /DeepSeek Harness（DSH）的可视化 Git 面板插件/)
  assert.doesNotMatch(zh, /内置 Git 面板插件/, 'describe this as an installable plugin, not a built-in DSH surface')
})

test('client half injects the alpha.3 dynamic ui-primitives row', () => {
  // alpha.3 moved ui-slots / ui-primitives / ui-dockkit out of the platform
  // seed table into immediately-loaded client plugins (packages/client/web/src/seed.ts
  // no longer lists ui-primitives). The guarded require at src/client.js:43 still
  // degrades when the row is absent, but a custom web roster would otherwise
  // materialize this factory before the primitives factory and permanently fall
  // back to the hand-drawn glyphs. Declare the row so the loader arrives it first.
  assert.ok(Array.isArray(pkg.dsh.client.inject), 'dsh.client.inject must stay an array')
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-primitives'),
    'alpha.3 requires the ui-primitives row as a client load-order dependency')
  assert.equal(new Set(pkg.dsh.client.inject).size, pkg.dsh.client.inject.length,
    'dsh.client.inject must not list a package twice')
})

test('cordis patch mounts exactly one row named dsh-git-board', () => {
  // Commented-out examples must not count: only live YAML lines are the mount.
  const active = patch.split('\n').filter((line) => !line.trim().startsWith('#')).join('\n')
  assert.match(active, /- insert:/)
  const names = active.match(/name: '([^']+)'/g) || []
  assert.deepEqual(names, ["name: 'dsh-git-board'"])
  assert.match(active, /id: git-board/)
})

test('client half uses the no-build ModuleLoader wrapper', () => {
  assert.match(client, /window\.__ModuleLoader__\.load\(\{/)
  assert.match(client, /id: 'dsh-git-board'/)
  assert.match(client, /factory: \(require\) =>/)
  assert.doesNotMatch(client, /^\s*import\s/m, 'client half must not use import')
  assert.doesNotMatch(client, /\bexport\s+(default\s+)?(const|function|class)\b/)
})

test('client half requires only baseline modules', () => {
  const calls = client.match(/require\((['"])([^'"]+)\1\)/g) || []
  assert.ok(calls.length > 0, 'expected at least one require call')
  for (const call of calls) {
    const name = call.slice(call.indexOf('(') + 2, call.length - 2)
    assert.ok(BASELINE.has(name), 'non-baseline require: ' + name)
  }
})

test('send-to-chat rides the composer facade with a guarded primitives require', () => {
  // The insertion channel is ui-conversation's SessionInput facade, reached
  // through ctx.get() probes (research brief docs/research/host-api-notes.md):
  // files insert structured reference chips, plain text rides the scoped
  // insert-text bail event. `inputTriggers...openReference` is a PREVIEW — it
  // never inserts, so the panel must not even call it.
  assert.match(client, /function composerTargetOf\(ctx, sessionId\)/, 'the probed composer target must exist')
  assert.match(client, /function insertIntoComposer\(ctx, sessionId, apply\)/, 'the CAS-retrying insert must exist')
  assert.match(client, /ctx\.get\('conversation'\)/, 'the conversation service is the insertion channel')
  assert.match(client, /ctx\.get\('sessions'\)/, 'the retained session scope comes from the sessions service')
  assert.match(client, /input\.insertReference\(/, 'file rows insert structured reference chips')
  assert.match(client, /slash\/input-insert-text/, 'plain text rides the scoped insert-text bail event')
  assert.match(client, /function fileMentionOf\(relPath\)/, 'the @-mention grammar must be inlined (the grammar package is not on the seed table)')
  assert.doesNotMatch(client, /\.openReference\(/, 'openReference opens a preview and must never be called for insertion')
  // Spans are DETECT coordinates; the published draft is the CLIPBOARD one.
  // Every span construction must go through the conversion — a bare
  // draft.length tail points past detectLength once a chip exists and the
  // edit silently fails (the v0.13.5 real-machine report).
  assert.match(client, /function detectTailSpanOf\(state\)/, 'the detect-coordinate conversion must exist')
  assert.match(client, /const span = detectTailSpanOf\(state\)/, 'the funnel must build its span through the conversion')
  assert.match(client, /const tail = detectTailSpanOf\(state\)/, 'the chip+text second leg must rebuild its tail through the conversion')
  assert.doesNotMatch(client, /start: state\.draft\.length/, 'a raw clipboard-length span would regress the probe failure')
  // A host without the seed module must degrade, not throw (invariant 1's spirit).
  assert.match(client, /let UIPrimitives = null/, 'the primitives module handle must default to null')
  assert.match(client, /try \{ UIPrimitives = require\('@deepseek-ai\/dsh-client-ui-primitives'\) \} catch/, 'the require must be guarded')
  assert.match(client, /function DiffBody\(props\) \{\n\s*return E\(LineDiff, \{/, 'the inline diff must reuse LineDiff so split/wrap stay reachable (#22)')
  assert.match(client, /UIPrimitives === null \|\| typeof UIPrimitives\.FileTypeIcon !== 'function'/, 'the file glyph must check the handle before use')
})

test('every send-to-chat surface is wired to the shared funnel', () => {
  // Branch rows and commit rows send plain text; change rows AND the
  // commit-detail file list send the reference. v0.14.1 removed the raw
  // PATH send on purpose (user feedback: two "send" items read as a
  // duplicate — the chip covers the file case, and 复制路径 + paste covers
  // the rare raw-string need), so the path key must be GONE everywhere.
  const hits = (key) => (client.match(new RegExp("t\\('" + key.replace(/\./g, '\\.') + "'\\)", 'g')) || []).length
  assert.ok(hits('menu.sendToChat') >= 4, 'menu.sendToChat must appear in branch, commit, change and detail-file menus (saw ' + hits('menu.sendToChat') + ')')
  assert.equal(hits('menu.sendFilePathToChat'), 0, 'the raw-path send item was removed (the @-chip covers it; 复制路径 remains)')
  assert.doesNotMatch(client, /'menu\.sendFilePathToChat'/, 'the path-send dictionary key is gone from every locale')
  assert.match(client, /commit\.hash\.slice\(0, 7\)/, 'commit rows send the short hash')
  assert.match(client, /onFileMenu: detailFileMenu/, 'the commit-detail file list must carry the context menu')
})

test('send payloads are self-describing (git commit / branch + repo, v0.13.3 feedback)', () => {
  // A bare short hash or branch name reads as noise out of context (v0.13.3
  // user feedback): the commit and branch sends must say WHAT they are and
  // WHERE from. The wording rides the fill() templates send.commitText /
  // send.branchText; the channel itself is unchanged. The file @-chip is
  // already self-describing and keeps its insertReference channel untouched.
  assert.match(client, /sendGitSummaryToChat\('send\.commitText', \{ hash: shortHash, subject: subject, repo: repoLabel \}\)/,
    'the commit payload carries hash + subject + repo')
  assert.match(client, /sendGitSummaryToChat\('send\.branchText', \{ name: entry\.name, repo: repoLabel \}\)/,
    'the branch payload carries the branch name + repo')
  assert.match(client, /const text = fill\(t\(key\), Object\.assign\(\{\}, values, \{ repo: repo \}\)\)/,
    'the payload text is a fill() template lookup, not a hand-built string')
  assert.match(client, /const repoLabel = repoRoot === null \? '' : baseName\(repoRoot\)/,
    'the repo label is the repo root basename')
  // fill() leaves unknown keys verbatim, so an unknown repo must become a
  // neutral placeholder INSIDE the helper — a literal {repo} must never reach
  // the chat.
  assert.match(client, /values\.repo === undefined \|\| values\.repo === '' \? '—' : values\.repo/,
    'an unknown repo degrades to a placeholder, never a literal {repo}')
  // A commit without a subject (git tolerates empty messages) must not fake
  // one: it degrades to the old bare-hash payload.
  assert.match(client, /if \(subject === ''\) \{ sendToComposer\(\{ text: shortHash, fallback: shortHash \}\); return \}/,
    'a commit without a subject degrades to the bare hash')
  // Both templates ship in ZH + EN + every LOCALES entry (21; the key-set test
  // would also catch a missing one, a named guard says WHY they must stay).
  for (const key of ['send.commitText', 'send.branchText']) {
    const occurrences = client.split("'" + key + "'").length - 1
    assert.ok(occurrences >= 2, key + ' must ship in ZH + EN + every LOCALES entry (saw ' + occurrences + ')')
  }
  // Both git-summary menus (branch + commit) close over the funnel and the
  // label; a stale closure would send the PREVIOUS repo's name (invariant 12:
  // dependency arrays are evaluated during render). The multi-select episode
  // (issue #13) appended copyValues to both arrays — the guard needs the pair
  // PRESENT, not last, so a lookahead tolerates trailing deps.
  const menuDeps = (client.match(/sendGitSummaryToChat, repoLabel(?=[,\]])/g) || []).length
  assert.ok(menuDeps >= 2, 'branch and commit menus must both list the funnel + repoLabel (saw ' + menuDeps + ')')
})

/* The host DiffBlock paints rows WITHOUT line-number attributes (a row is a
   plain div carrying `row.text`; the +/- prefixes live in CSS ::before
   content), so the diff-pane menu reconstructs numbers by replaying the row
   kinds from the patch's first hunk header. That plumbing sits between two
   markers as a PURE block — slice it out and drive the real implementation,
   exactly like the pane sizing core. `fill` (used by the payload templates)
   and `diffLines` (used by the hand-drawn rows) are sliced along. */
function diffSelectionCore() {
  const fillStart = client.indexOf('function fill(template, values)')
  const fillEnd = client.indexOf('/* ============================== api')
  assert.ok(fillStart >= 0 && fillEnd > fillStart, 'the fill() helper must stay sliceable')
  const start = client.indexOf('function diffLines(patch)')
  const coreStart = client.indexOf('/* ---- diff selection core')
  const coreEnd = client.indexOf('/* ---- end diff selection core')
  assert.ok(start >= 0 && coreStart > start && coreEnd > coreStart, 'the diff selection core must keep its markers')
  return new Function(client.slice(fillStart, fillEnd) + '\n' + client.slice(start, coreEnd)
    + '\nreturn { DIFF_SNIPPET_MAX: DIFF_SNIPPET_MAX, hunkStartOf: hunkStartOf, hunkHeadersOf: hunkHeadersOf,'
    + ' beforeContentKind: beforeContentKind, lineSpanFromKinds: lineSpanFromKinds, rowSpanOfRows: rowSpanOfRows,'
    + ' linesLabelOf: linesLabelOf, lineSpanLabelOf: lineSpanLabelOf, diffSpanTextOf: diffSpanTextOf,'
    + ' diffLines: diffLines, fill: fill }')()
}

function composerSendCore() {
  const start = client.indexOf('function fileMentionOf(relPath)')
  const end = client.indexOf('/* ============================== diff ============================== */')
  assert.ok(start >= 0 && end > start, 'the composer send core must stay sliceable')
  return new Function(client.slice(start, end)
    + '\nreturn { fileMentionOf: fileMentionOf, detectTailSpanOf: detectTailSpanOf }')()
}

test('composer tail spans are built in DETECT coordinates, not clipboard ones (v0.13.5 real-machine fix)', () => {
  // projection.ts: detectText counts every chip as ONE U+FFFC, while the
  // published InputState.draft is the clipboard projection where a chip
  // expands to its full @path. selectSpan rejects end > detectLength, so a
  // tail from draft.length silently kills the text leg once a chip exists —
  // the conversion subtracts every occurrence's (length - 1).
  const core = composerSendCore()
  // No chips: the two projections agree, the tail is the plain draft length.
  assert.deepEqual(core.detectTailSpanOf({ draft: 'abc', draftRev: 2, occurrences: [] }),
    { start: 3, end: 3, draftRev: 2 })
  // One chip (the exact failing shape): '@deploy/x/f.md' is 14 clipboard
  // chars but ONE detect char — the tail moves back by 13 (draft 18 → 5,
  // exactly detectText = '\uFFFC 第3行').
  assert.deepEqual(core.detectTailSpanOf({ draft: '@deploy/x/f.md 第3行', draftRev: 5, occurrences: [
    { offset: 0, length: 14, clipboardText: '@deploy/x/f.md' },
  ] }), { start: 5, end: 5, draftRev: 5 }, 'the text leg span must land inside detectLength even right after the chip leg')
  // A draft the USER already seeded with a chip affects the plain-text sends too.
  assert.deepEqual(core.detectTailSpanOf({ draft: 'todo @src/a.ts then', draftRev: 9, occurrences: [
    { offset: 5, length: 9, clipboardText: '@src/a.ts' },
  ] }), { start: 11, end: 11, draftRev: 9 })
  // Two chips subtract twice.
  assert.deepEqual(core.detectTailSpanOf({ draft: '@a/x @b/y!', draftRev: 4, occurrences: [
    { offset: 0, length: 4, clipboardText: '@a/x' },
    { offset: 5, length: 4, clipboardText: '@b/y' },
  ] }), { start: 4, end: 4, draftRev: 4 })
  // Degenerate states refuse instead of inventing a span.
  assert.equal(core.detectTailSpanOf(null), null)
  assert.equal(core.detectTailSpanOf({ draft: 5, draftRev: 1, occurrences: [] }), null)
  assert.equal(core.detectTailSpanOf({ draft: 'abc', occurrences: [] }), null)
  assert.equal(core.detectTailSpanOf({ draft: '', draftRev: 1, occurrences: [
    { offset: 0, length: 99, clipboardText: '@ghost' },
  ] }), null, 'a negative tail must never be handed to the editor')
})

test('the diff selection core maps hunk headers to file line numbers (v0.13.5)', () => {
  const core = diffSelectionCore()

  /* A realistic two-hunk patch. Hunk 1: @@ -10,7 +10,8 @@ — 3 ctx + 1 del + 3
     add + ... let the numbers below carry it. Hunk 2 sits 40 lines lower, so
     every replay has to CROSS the second header to prove the first header
     seeds the whole walk and per-kind counters do the rest. */
  const PATCH = [
    'diff --git a/src/app.js b/src/app.js',
    'index 1111111..2222222 100644',
    '--- a/src/app.js',
    '+++ b/src/app.js',
    '@@ -10,7 +10,8 @@ const config = {',
    ' const a = 1',        // ctx: old 10, new 10
    ' const b = 2',        // ctx: old 11, new 11
    '-const removed = 3',  // del: old 12
    '+const added = 4',    // add: new 12
    '+const added2 = 5',   // add: new 13
    ' const c = 6',        // ctx: old 13, new 14
    ' const d = 7',        // ctx: old 14, new 15
    ' const e = 8',        // ctx: old 15, new 16
    '@@ -50,6 +52,7 @@ export function main() {',
    ' main()',             // ctx: old 50, new 52
    ' prep()',             // ctx: old 51, new 53
    '-gone()',             // del: old 52
    '-gone2()',            // del: old 53
    '+here()',             // add: new 54
    '+here2()',            // add: new 55
    '+here3()',            // add: new 56
    ' finish()',           // ctx: old 54, new 57
    ' end()',              // ctx: old 55, new 58
  ].join('\n')

  // The first header seeds the replay, and only the first one counts.
  assert.deepEqual(core.hunkStartOf(PATCH), { oldLine: 10, newLine: 10 })
  assert.deepEqual(core.hunkStartOf('@@ -3,1 +3,1 @@\n x'), { oldLine: 3, newLine: 3 })
  assert.equal(core.hunkStartOf('diff --git a/x b/x\nbinary'), null, 'a headerless patch has no coordinates')
  // A multi-hunk diff restarts BOTH counters at every @@ line: the replay
  // needs one seed per hunk, in patch order.
  const headers = core.hunkHeadersOf(PATCH)
  assert.deepEqual(headers, [{ oldLine: 10, newLine: 10 }, { oldLine: 50, newLine: 52 }])

  /* Host-diffBlock path. A real body renders: the path row (chrome), hunk 1,
     a `⋯` gap row (chrome), hunk 2 — and the CHROME ROWS are what re-bases
     the counters to the next header. A flat kinds list without them would
     keep counting straight through the second header, so the cross-hunk
     assertions run against the WITH-chrome sequence only. */
  const rows = core.diffLines(PATCH)
  const kinds = rows.filter((row) => row.kind === 'ctx' || row.kind === 'del' || row.kind === 'add').map((row) => row.kind)
  assert.equal(kinds.length, 17)
  const withChrome = [null].concat(kinds.slice(0, 8), [null], kinds.slice(8))
  // path row, hunk 1 (8 rows), gap row, hunk 2 (9 rows)
  assert.equal(withChrome.length, 19)
  // First hunk, flat kinds: numbers from the first header.
  assert.deepEqual(core.lineSpanFromKinds(kinds, 0, 1, headers), { start: 10, end: 11, old: false })
  assert.deepEqual(core.lineSpanFromKinds(kinds, 2, 4, headers), { start: 12, end: 13, old: false },
    'mixed del+add span rides the new side')
  assert.deepEqual(core.lineSpanFromKinds(kinds, 2, 2, headers), { start: 12, end: 12, old: true },
    'a pure deletion reports OLD numbers, flagged as such')
  assert.deepEqual(core.lineSpanFromKinds(kinds, 3, 3, headers), { start: 12, end: 12, old: false },
    'one added line reports its new number, start == end')
  // With the chrome rows in: the gap re-bases to the second header.
  assert.equal(core.lineSpanFromKinds(withChrome, 0, 0, headers), null, 'the path row alone has no numbers')
  assert.deepEqual(core.lineSpanFromKinds(withChrome, 1, 2, headers), { start: 10, end: 11, old: false })
  assert.deepEqual(core.lineSpanFromKinds(withChrome, 12, 15, headers), { start: 54, end: 55, old: false },
    'a span across the gap reads on the NEW side of the SECOND header')
  assert.deepEqual(core.lineSpanFromKinds(withChrome, 12, 13, headers), { start: 52, end: 53, old: true },
    "a pure deletion in the second hunk reports that hunk's OLD numbers")
  assert.deepEqual(core.lineSpanFromKinds(withChrome, 14, 14, headers), { start: 54, end: 54, old: false })
  assert.deepEqual(core.lineSpanFromKinds(withChrome, 17, 18, headers), { start: 57, end: 58, old: false },
    'context after the additions keeps counting from the same header')
  // Chrome-only span (path row or gap): no numbers at all.
  assert.equal(core.lineSpanFromKinds(withChrome, 9, 9, headers), null)
  assert.equal(core.lineSpanFromKinds([null, null], 0, 1, headers), null, 'a selection on path/gap rows has no line numbers')
  assert.equal(core.lineSpanFromKinds('nope', 0, 0, headers), null, 'non-array input degrades to null')
  assert.equal(core.lineSpanFromKinds(kinds, 0, 1, []), null, 'no headers, no coordinates')

  /* Hand-drawn path: diffLines rows carry both numbers already; the span
     must agree with the replayed one (row indexes include meta/hunk rows). */
  // rows: 0 diff, 1 index, 2 ---, 3 +++, 4 @@1, 5..12 body1, 13 @@2, 14..22 body2
  assert.deepEqual(core.rowSpanOfRows(rows, 7, 7), { start: 12, end: 12, old: true }, 'the deleted row reports its old number')
  assert.deepEqual(core.rowSpanOfRows(rows, 7, 9), { start: 12, end: 13, old: false }, 'mixed span rides the new side')
  assert.deepEqual(core.rowSpanOfRows(rows, 14, 15), { start: 52, end: 53, old: false }, 'the second hunk header re-bases both counters')
  assert.deepEqual(core.rowSpanOfRows(rows, 16, 19), { start: 54, end: 55, old: false }, 'cross-header spans stay on the new side')
  assert.deepEqual(core.rowSpanOfRows(rows, 20, 22), { start: 56, end: 58, old: false }, 'context after the additions keeps counting')
  assert.equal(core.rowSpanOfRows(rows, 0, 1), null, 'meta rows carry no numbers')
  assert.equal(core.rowSpanOfRows(rows, 3, 2), null, 'an inverted range is refused')

  // Labels: a single line stays bare, a range takes the en dash.
  assert.equal(core.linesLabelOf(7, 7), '7')
  assert.equal(core.linesLabelOf(7, 9), '7–9')
})

test('diff line payloads are self-describing in the 21-gate dictionaries (v0.13.5)', () => {
  const core = diffSelectionCore()
  const zhStart = client.indexOf('const ZH = {')
  let depth = 0
  let zhEnd = -1
  for (let index = client.indexOf('{', zhStart); index < client.length; index += 1) {
    if (client[index] === '{') depth += 1
    else if (client[index] === '}') {
      depth -= 1
      if (depth === 0) { zhEnd = index + 1; break }
    }
  }
  const ZH = new Function(client.slice(zhStart, zhEnd) + '\nreturn ZH')()
  const t = (key) => ZH[key]
  assert.equal(t('send.diffLinesCommit'), '{lines}(提交 {hash}「{subject}」@ {branch})', 'the zh templates must stay intact for this test to read them')

  // Commit context: short hash, subject truncated to 60, HEAD branch.
  const long = 'word '.repeat(30).trim()
  assert.equal(core.diffSpanTextOf(t, { kind: 'commit', hash: 'a1b2c3d4e5f6', subject: 'Fix the thing' }, { start: 7, end: 9, old: false }, 'main'),
    '第 7–9 行(提交 a1b2c3d「Fix the thing」@ main)')
  assert.equal(core.diffSpanTextOf(t, { kind: 'commit', hash: 'a1b2c3d4e5f6', subject: long }, { start: 3, end: 3, old: false }, ''),
    '第 3 行(提交 a1b2c3d「' + long.slice(0, 60) + '」@ —)', 'the subject is truncated and a missing branch degrades to a dash')
  assert.equal(core.diffSpanTextOf(t, { kind: 'commit', hash: '', subject: '' }, { start: 5, end: 6, old: true }, 'dev'),
    '第 5–6 行(旧行号)(提交 —「—」@ dev)', 'an old-numbered span says so; an unknown hash/subject degrade, never fake')

  // Worktree context: staged vs uncommitted comes from the pane's own state.
  assert.equal(core.diffSpanTextOf(t, { kind: 'worktree', staged: true }, { start: 12, end: 12, old: false }, ''),
    '第 12 行(工作区已暂存)')
  assert.equal(core.diffSpanTextOf(t, null, { start: 18, end: 19, old: true }, ''),
    '第 18–19 行(旧行号)(工作区未提交)', 'a null context reads as the working tree, uncommitted')
})

test('the diff pane context menu reads the selection before the menu opens (v0.13.5)', () => {
  // The pane carries its own menu; a selection OUTSIDE the diff rows keeps
  // the browser's own menu (no preventDefault, no items).
  assert.match(client, /onContextMenu: onDiffPaneContextMenu/, 'the diff pane must carry its own context menu')
  const handler = client.slice(client.indexOf('const onDiffPaneContextMenu'), client.indexOf('const submitDialog'))
  assert.ok(handler.length > 200 && handler.length < 4000, 'the handler must be found whole')
  assert.match(handler, /const saved = savedSelectionOf\(\)/, 'the window selection is captured FIRST')
  assert.match(client, /getRangeAt\(0\)\.cloneRange\(\)/, 'the captured range is a CLONE — some platforms clear it under the menu')
  assert.match(handler, /if \(saved === null \|\| resolved === null\) return/, 'no diff selection keeps the browser menu (preventDefault skipped)')
  assert.ok(handler.indexOf('preventDefault') < handler.indexOf('openMenuAt'), 'the browser menu is only suppressed for real diff selections')
  assert.match(handler, /DIFF_SNIPPET_MAX/, 'the snippet degradation truncates like the core promises')

  // Forward-compat guard (v0.13.5): the rows may be HOST-rendered
  // (ui-primitives DiffBlock), and a future DSH may give that component its
  // own context-menu surface. React dispatches inner handlers first, so the
  // pane handler MUST defer to defaultPrevented before doing anything —
  // the host menu stands alone, never two menus, never an override. This
  // assertion pins the check to the FIRST statement of the handler so a
  // casual refactor cannot drop it.
  const deferPos = handler.indexOf('if (event.defaultPrevented === true) return')
  assert.ok(deferPos >= 0, 'the pane handler must defer to inner defaultPrevented (ours is a last resort, the host menu wins)')
  assert.ok(deferPos < handler.indexOf('const saved = savedSelectionOf()'), 'the defer check runs before the selection is even read')

  // The funnel gains a chip+text leg: the @file chip first, then the line
  // sentence at the NEW draft tail (the chip changed draft and rev).
  assert.match(client, /slash\/input-insert-text', \{ text: payload\.text, span: tail \}/,
    'the line-range sentence rides the text leg after the chip')
  assert.match(client, /if \(chipApplied === false\) return false/, 'a lost chip leg retries the whole payload')
  assert.match(client, /return true\n          \}\n          if \(payload\.appearance !== undefined\) \{/,
    'a chip that landed reads as sent even when the text leg lost its race')

  // The pane context rides the patch state and clears wherever the patch does
  // (pickRepo, selectCommit, detail close, inline pane close). Switching the
  // main pane to the worktree tab keeps the loaded diff, exactly like the
  // history/diff tabs already do.
  assert.match(client, /const \[diffContext, setDiffContext\] = useState\(null\)/)
  // v0.27: the clear moved into one resetDiff funnel so it could also bump
  // the request stamp and drop the dedupe window; those entry points call it.
  assert.match(client, /const resetDiff = useCallback\(\(\) => \{[\s\S]*?setDiffContext\(null\)/)
  const resets = (client.match(/resetDiff\(\)/g) || []).length
  assert.ok(resets >= 4, 'the diff context must clear wherever the patch clears (saw ' + resets + ' resetDiff calls)')
  // v0.14: the open verbs moved into ONE funnel, showDiff (external preview
  // first, inline pane as the fallback). The context contract survives
  // verbatim inside the funnel's inline legs.
  assert.match(client, /setDiffContext\(\{ kind: 'worktree', staged: seed\.staged === true, untracked: seed\.untracked === true \}\)/,
    'the worktree pane remembers whether it shows staged, unstaged or untracked (showDiff inline leg)')
  assert.match(client, /setDiffContext\(\{ kind: 'commit', hash: seed\.hash, subject: seed\.subject \|\| '' \}\)/,
    'the commit-detail pane carries hash + subject at open time (showDiff inline leg)')
  // The funnel itself: external channel first (seat onOpenDiff, then the
  // base's openTab toward the right sidebar), inline only as a fallback —
  // and the external ref carries the repo root both ways (worktree + repoRoot)
  // so a multi-root workspace cannot land the diff in the wrong repository.
  assert.match(client, /if \(previewDiff\(seed\) === true\) return/,
    'every diff verb goes through the preview funnel')
  // Issue #22 shipped a boolean switch here; issue #28 replaced it with a
  // three-way placement (panel / right sidebar / bottom workbench) because one
  // boolean decided BOTH whether and where a diff opened. Inline-first stays the
  // default so the panel's own split / wrap switches survive installing
  // dsh-better-sidebar; only the "inside the panel" answer stops the hand-off.
  assert.match(client, /if \(placement === 'inline'\) return false/,
    'the placement setting must gate the external hand-off chain')
  assert.match(client, /function diffPlacementOf\(\) \{/,
    'the placement setting is read through one helper')
  assert.match(client, /function reviewRowSpanOf\(body, fromRow, toRow\)/,
    'selections inside the review renderer read the printed line numbers')
  assert.match(client, /span = reviewRowSpanOf\(from\.body, from\.row, to\.row\)/,
    'the review branch must be wired into resolveDiffSelection')
  assert.match(client, /worktree: repoRoot, repoRoot: repoRoot/,
    'the external diff ref pins the repository root')

  // Nine new keys × 21 gates (the key-set test checks exact equality; this
  // says WHY they exist).
  for (const key of ['menu.sendDiffLinesToChat', 'menu.sendDiffSnippetToChat', 'menu.copyDiffRef', 'send.diffLinesCommit', 'send.diffLinesWorktree', 'send.diffStaged', 'send.diffUnstaged', 'send.diffNewLines', 'send.diffOldLines']) {
    const occurrences = client.split("'" + key + "'").length - 1
    assert.ok(occurrences >= 2, key + ' must ship in ZH + EN + every LOCALES entry (saw ' + occurrences + ')')
  }
})

test('the conversation seat convergence is a controlled loop with a content trigger (v0.13.3 fix)', () => {
  // One feedback pass was not enough on the real host: content mounts AFTER
  // the first pass (composer, hero, diff) and re-opens the overflow, and the
  // ResizeObserver only sees the scrollport's own size. The seat must own a
  // bounded convergence LOOP (4 rAF rounds, overwrite-style so rounds cannot
  // compound, 240 floor) re-run by every trigger — and a host without the
  // conversation scrollport must skip the whole thing silently.
  const start = client.indexOf('Leftover wheel scroll, root cause')
  const end = client.indexOf('const scope = useMemo(() => ({ cwd: cwd, sessionId: sessionId }), [cwd, sessionId])')
  assert.ok(start >= 0 && end > start, 'the seat sizing effect block must exist')
  const effect = client.slice(start, end)
  assert.match(effect, /base\.current = Math\.round\(scroll\.clientHeight - offset - 8\)/,
    'measure() recomputes the UNCORRECTED base on every pass')
  assert.match(effect, /const overflow = scroll\.scrollHeight - scroll\.clientHeight\n            if \(overflow <= 1\) return/,
    'a convergence round stops once no meaningful overflow (>1px) is left')
  assert.match(effect, /leftover\.current = overflow\n            setSeatHeight\(Math\.max\(240, base\.current - overflow\)\)/,
    'the correction is recorded overwrite-style and clamps at 240')
  assert.match(effect, /if \(rounds < 4\) requestAnimationFrame\(step\)/,
    'the convergence loop is bounded (at most 4 rAF rounds)')
  assert.match(effect, /typeof MutationObserver === 'function'/,
    'the content watcher is feature-probed like the resize one')
  assert.match(effect, /mutationObserver\.observe\(scroll, \{ childList: true, subtree: true \}\)/,
    'the watcher covers content mounting later (childList + subtree)')
  assert.match(effect, /setTimeout\(\(\) => \{ mutationTimer = null; measure\(\) \}, 120\)/,
    'the mutation burst is debounced (~120ms)')
  assert.match(effect, /if \(mutationTimer !== null\) clearTimeout\(mutationTimer\)/,
    'a new burst replaces the pending debounce')
  assert.match(effect, /if \(mutationObserver !== undefined\) mutationObserver\.disconnect\(\)/,
    'unmount disconnects the watcher together with the resize one')
  assert.match(effect, /try \{ scroll = el\.closest\('\[data-conversation-scroll\]'\) \} catch/,
    'probing the host structure rides a try/catch: a missing scrollport skips silently')
})

test('immersive width handles are hidden by descent, not sibling adjacency', () => {
  // alpha.3 renders the scroll body through the conversation.hero.frame slot.
  // A third-party frame occupant wraps it in [data-slot-children], so the old
  // [data-conversation-scroll] ~ [data-width-handle] rule silently stops
  // matching. The content root is stable; reach the handles from there.
  assert.match(client, /\[data-conversation-content\]:has\(\.board-conversation-seat\[data-immersive="1"\]\) \[data-width-handle\]\{display:none\}/,
    'the hide rule must descend from the conversation content root')
  assert.doesNotMatch(client, /\[data-conversation-scroll\][^\n]*~ \[data-width-handle\]/,
    'the width handle must not depend on being a following sibling of the scroll body')
})

test('client API base is mount-relative (sub-path support, issue #4)', () => {
  // dsh 0.1.7 serves the shell with <base href="./">: document.baseURI is the
  // mount the page loaded from, and fetch() resolves relative URLs against it.
  // An origin-absolute base ('/dsh-git-board/api') would escape the mount and
  // 404 behind any strict prefix-stripping proxy.
  const match = client.match(/const API_BASE = '([^']+)'/)
  assert.ok(match, 'API_BASE declaration missing')
  const base = match[1]
  assert.ok(!base.startsWith('/'), 'API_BASE must be document-relative, not origin-absolute: ' + base)
  // Resolve the SHIPPED constant exactly the way the browser does, under both
  // serving shapes: a prefix-stripping proxy mount and the origin root.
  assert.equal(
    new URL(base + '/repos', 'http://dsh.internal/dsh/').pathname,
    '/dsh/dsh-git-board/api/repos',
    'under a sub-path mount the call must stay inside the mount',
  )
  assert.equal(
    new URL(base + '/repos', 'http://dsh.internal/').pathname,
    '/dsh-git-board/api/repos',
    'at the origin root the call must keep today\'s upstream path',
  )
  // The desktop renderer is the other document owner: it loads dsh-app://app/
  // and injects no <base> (its document directory already is the root), so the
  // relative form has to resolve to exactly the absolute form it replaced.
  assert.equal(
    new URL(base + '/repos', 'dsh-app://app/').href,
    new URL('/' + base + '/repos', 'dsh-app://app/').href,
    'the desktop document base must not change what the call resolves to',
  )
})

test('plugin API calls fall back to the remote pairing proxy on auth rejection (issue #9)', async () => {
  // dsh-remote-web-ui's browser channel rewrites only the host's own /api/,
  // /sidebar/, /git/ and /pet/ prefixes onto its /remote/ proxy — a
  // plugin-owned route is not on the list, so from a paired remote client the
  // direct call reaches the harness browser-auth gate and comes back
  // 401/403 'forbidden' (both the sidebar tab and the dock panel refused to
  // open). The fix retries the same request through the proxy, which serves
  // any loopback path under /remote/<full pathname> with the device
  // credentials — admitted by our own loopback fence.
  const core = client.slice(
    client.indexOf('/* ---- remote channel fallback core'),
    client.indexOf('/* ---- end remote channel fallback core'))
  assert.ok(core.length > 200, 'the pure fallback core must exist in the client half')
  // URL shape mirrors the boot patch exactly: '/remote' + the request's FULL
  // pathname (mount prefix included) + search — resolved through the same
  // base the direct fetch used (document.baseURI, which honours <base href>).
  const helpers = new Function('window', 'document', core
    + '\nreturn { remoteFallbackUrl: remoteFallbackUrl, isAuthRejection: isAuthRejection, answersJson: answersJson }')
  const atMount = helpers({ location: { href: 'http://dsh.internal/dsh/session' } },
    { baseURI: 'http://dsh.internal/dsh/' })
  assert.equal(atMount.remoteFallbackUrl('dsh-git-board/api/resolve'),
    '/remote/dsh/dsh-git-board/api/resolve', 'under a sub-path mount the retry stays inside the mount')
  const atRoot = helpers({ location: { href: 'http://dsh.internal/session/x' } },
    { baseURI: 'http://dsh.internal/' })
  assert.equal(atRoot.remoteFallbackUrl('dsh-git-board/api/resolve'),
    '/remote/dsh-git-board/api/resolve', 'at the origin root the retry keeps the plugin path')
  assert.equal(atRoot.remoteFallbackUrl('dsh-git-board/api/list?q=1'),
    '/remote/dsh-git-board/api/list?q=1', 'the query string survives the rewrite')
  // Without a document (SSR / exotic hosts) the page URL is the base, and
  // without either the catch branch degrades to a plain prefix.
  const pageBase = helpers({ location: { href: 'http://dsh.internal/dsh/session/' } }, undefined)
  assert.equal(pageBase.remoteFallbackUrl('dsh-git-board/api/resolve'),
    '/remote/dsh/session/dsh-git-board/api/resolve', 'the page URL resolves relative paths against its directory')
  const bare = helpers(undefined, undefined)
  assert.equal(bare.remoteFallbackUrl('dsh-git-board/api/resolve'), '/remote/dsh-git-board/api/resolve')
  assert.equal(bare.remoteFallbackUrl('/dsh-git-board/api/resolve'), '/remote/dsh-git-board/api/resolve',
    'a leading slash is not doubled')
  // Only the auth fence trips the retry; real answers (200, 404, 422…) are
  // never masked by a second request.
  for (const status of [401, 403]) assert.equal(bare.isAuthRejection(status), true)
  for (const status of [200, 400, 404, 422, 500]) assert.equal(bare.isAuthRejection(status), false)
  // Only a proxy answer that parses as a JSON object may take over the channel
  // (issue #20: with no remote-web-ui the SPA fallback answers 405 with an
  // EMPTY body — adopting it surfaced a bare 'HTTP 405' instead of the real
  // 403 refusal).
  assert.equal(await bare.answersJson({ clone: () => ({ json: async () => ({ ok: false, error: { code: 'forbidden' } }) }) }),
    true, 'a JSON answer is a proxy answer')
  assert.equal(await bare.answersJson({ clone: () => ({ json: async () => { throw new SyntaxError('Unexpected end of JSON input') } }) }),
    false, 'an empty 405 body proves there is no proxy here')
  assert.equal(await bare.answersJson({ clone: () => ({ json: async () => { throw new SyntaxError('Unexpected token <') } }) }),
    false, 'an HTML fallback page is not a proxy answer')
  assert.equal(await bare.answersJson({ clone: () => ({ json: async () => null }) }), false, 'a JSON null is not the route envelope')
  // The retry is sticky: once the proxy answered, later calls skip the doomed
  // direct round trip; a retry that is ITSELF an auth rejection never flips
  // the switch (a genuine cross-site refusal cannot be masked).
  const request = client.slice(client.indexOf('async function request(method, payload)'), client.indexOf('/* ============================== storage'))
  assert.match(request, /viaRemoteChannel === true/, 'sticky mode short-circuits the direct call')
  assert.match(request, /if \(isAuthRejection\(retried\.status\) !== true && \(await answersJson\(retried\)\) === true\) \{\n\s+viaRemoteChannel = true/, 'only a JSON, non-auth answer from the proxy flips the sticky switch')
  assert.match(request, /const retried = await fetch\(remoteFallbackUrl\(direct\), init\)/, 'the retry reuses the same init (method, headers, body)')
  // Host side of issue #20: a plain-HTTP LAN page is not a secure context and
  // sends no Sec-Fetch-* header, so the fence falls back to comparing the
  // browser-written Origin/Referer against Host; the 403 now explains the
  // rule instead of saying 'forbidden'.
  assert.match(host, /function authorityKey\(value, protocol\)/, 'authority normalization exists')
  assert.match(host, /function sameOriginOf\(req, host\)/, 'the same-origin fallback exists')
  const trusted = host.slice(host.indexOf('function sameOriginOf(req, host)'), host.indexOf('function isTrusted(req)'))
  assert.match(trusted, /headerOf\(req, 'origin'\)/, 'the fallback reads Origin')
  assert.match(trusted, /headerOf\(req, 'referer'\)/, 'the fallback reads Referer')
  assert.match(trusted, /candidates\.add\(authorityKey\(host, 'https:'\)\)/, 'an implicit Host port accepts either scheme default')
  const fence = host.slice(host.indexOf('function isTrusted(req)'), host.indexOf('function isTrusted(req)') + 900)
  assert.match(fence, /if \(site === 'same-origin' \|\| site === 'same-site'\) return true/, 'the Sec-Fetch path still comes first')
  assert.match(fence, /return sameOriginOf\(req, host\)/, 'the fallback closes the fence')
  assert.match(host, /non-loopback request must be same-origin/, 'the 403 explains the fence')
})

/** One rule out of the client half's injected stylesheet, by exact selector. */
function cssRule(selector) {
  const start = client.indexOf("'" + selector + '{')
  assert.ok(start >= 0, 'stylesheet rule missing: ' + selector)
  const end = client.indexOf("'", start + 1)
  return client.slice(start + 1, end)
}

test('the rc.2 surface contract: theme-owned menu material on its own layer', () => {
  // dsh 0.1.7-rc.2 (docs/web-styling.md "Component rules") made the menu material
  // theme-owned: dropdown/context/selection menus take `--dsw-menu-surface-fill`
  // plus `--dsw-menu-backdrop-filter` (or, without MenuSurface's macOS backing,
  // `--dsw-specific-menu`, whose darwin fill is 94% opaque), and feature/platform
  // CSS must not override either. The old rule painted its own opaque layer fill,
  // borrowed `--dsh-any-blur-card-panels` as the filter and re-added a neutral
  // border under a hand-rolled shadow — all three are now guarded.
  const menu = cssRule('.board-menu')
  assert.match(menu, /border:0/, 'an elevated surface carries the hairline inside its shadow, not a border')
  assert.doesNotMatch(menu, /background:var\(--dsw-alias-bg-layer-/, 'the menu must not override the theme material')
  assert.doesNotMatch(menu, /--dsh-any-/, 'platform CSS must not override the theme material')
  // Filtering stays on an isolated layer: on the card itself it would become the
  // backdrop root and the containing block of every descendant.
  const material = cssRule('.board-menu::before')
  assert.match(material, /z-index:-1/, 'the material must paint on its own layer behind the rows')
  assert.match(material, /border-radius:inherit/)
  assert.match(material, /background:var\(--dsw-specific-menu,/)
  assert.match(material, /backdrop-filter:var\(--dsw-menu-backdrop-filter,/)
  assert.match(material, /pointer-events:none/)
  // Invariant 13 (panel-internal overlays) survives the restructure: the PANEL
  // anchor moved to the new `.board-menu-wrap` (the submenu needs a shared
  // positioning parent), the card itself no longer carries position — but the
  // wrapper is still absolute inside `.board-root`, the scroller is a separate
  // box, and the theme's dark-menu stroke hook rides the card exactly as
  // MenuSurface sets it.
  assert.match(cssRule('.board-menu-wrap'), /position:absolute/)
  assert.match(menu, /isolation:isolate/)
  // border-box so `max-height: calc(100% - 8px)` caps the WHOLE card: content-box
  // sizing let the 8px of padding escape the cap, and a tall context menu in a
  // short bottom workbench (185px) stuck 4px past the panel edge. Measured with a
  // HEAD (v0.7.2) baseline tarball in the same instance: 187px of menu in a 185px
  // panel. The clamp only holds while BOTH declarations are present — border-box
  // alone would still let a 16px menu escape an 8px inset, and the 8px inset alone
  // only balances against `left/top >= 4` in ContextMenu.
  assert.match(menu, /box-sizing:border-box/)
  assert.match(menu, /max-height:calc\(100% - 8px\)/)
  assert.match(cssRule('.board-menu-wrap'), /max-width:calc\(100% - 8px\)/)
  assert.match(client, /className: 'board-menu-scroll'/)
  assert.match(client, /'data-menu-material': 'translucent'/)
  assert.doesNotMatch(client, /createPortal/, 'overlays must stay inside .board-root')
})

test('the rc.2 surface contract: elevation instead of border plus shadow', () => {
  // "Never pair a `--dsw-alias-border-*` border with an lv/elevation shadow"
  // (docs/web-styling.md) — the 0.5px hairline is the first elevation layer.
  // Dialogs take the panel radius; the menu keeps the compact tier (outer R12,
  // 4px padding, R8 rows) from docs/ui-radius.md.
  for (const selector of ['.board-menu', '.board-dialog', '.board-toast']) {
    const text = cssRule(selector)
    assert.match(text, /box-shadow:var\(--dsw-elevation-(prominent|panel)/, selector + ' must take a shared elevation')
    assert.doesNotMatch(text, /border:1px solid var\(--dsw-alias-border-/, selector + ' must not pair a neutral border with elevation')
  }
  assert.match(cssRule('.board-menu'), /border-radius:var\(--dsw-radius-md,/)
  assert.match(cssRule('.board-dialog'), /border-radius:var\(--dsw-radius-panel,/)
  // Modal masks keep the translucent dark fill and take their blur from the
  // theme (`--dsw-mask-blur` is `none`, so the declaration is a no-op today).
  assert.match(cssRule('.board-overlay'), /backdrop-filter:var\(--dsw-mask-blur,/)
})

test('the rc.2 surface contract: one focus colour, radius tokens, round capsules', () => {
  // The theme owns `--dsw-focus-ring-color` / `--dsw-focus-ring-width` and blanks
  // the colour under `html[data-input-modality='pointer']` for everything that is
  // not `:read-write` (ui-theme/src/styles/focus.css), so a component may own its
  // offset and width but never its colour. The old rule used `:focus` with its own
  // colour, which painted a ring on pointer clicks too.
  assert.match(client, /\.board-select:focus-visible\{outline:1px solid var\(--dsw-focus-ring-color,/)
  assert.doesNotMatch(client, /\.board-select:focus\{outline:/, 'focus feedback must follow the input modality')
  // Text controls keep their own feedback (the shipped Input.module.css pattern:
  // outline:none plus a focus-within border colour) and use the shared colour.
  assert.match(client, /\.board-input:focus\{border-color:var\(--dsw-alias-state-business-primary,/)
  assert.match(client, /\.board-textarea:focus\{border-color:var\(--dsw-alias-state-business-primary,/)

  const css = client.slice(client.indexOf('const CSS = ['), client.indexOf('].join('))
  // docs/ui-radius.md: consume the named scale instead of local values, except
  // deliberate full-round shapes, which pair `corner-shape: round` in-rule so the
  // superellipse does not deform them.
  const radii = [...css.matchAll(/border-radius:([^;'}]+)/g)].map((match) => match[1].trim())
  assert.ok(radii.length >= 12, 'expected the radius scale to be consumed throughout, saw ' + radii.length)
  for (const value of radii) {
    assert.match(
      value,
      /^(var\(--dsw-radius-|calc\(var\(--dsw-radius-|inherit$|50%$|999px$)/,
      'off-scale radius literal (use a --dsw-radius-* token): ' + value,
    )
  }
  const capsules = [...css.matchAll(/border-radius:999px;([^}]*)/g)]
  assert.ok(capsules.length >= 3, 'expected the pill chips to survive, saw ' + capsules.length)
  for (const capsule of capsules) {
    assert.match(capsule[1], /corner-shape:round/, 'a full-round radius must pair corner-shape: round')
  }
  // Double-era posture: every rc.2 token needs a fallback, because the plugin
  // still installs on hosts that predate the scale (engines.dsh >= 0.1.2-0).
  for (const match of css.matchAll(/var\((--dsw-(?:radius|elevation|focus-ring|menu|mask|specific-menu)[a-z0-9-]*)\s*(,|\))/g)) {
    assert.equal(match[2], ',', 'rc.2 token without a fallback: ' + match[1])
  }
})

test('client half has three doors: better-sidebar, native right sidebar, conversation view tab', () => {
  assert.match(client, /const TAB_ID = 'dsh-git-board:panel'/)
  assert.match(client, /single: true/)
  // Door 1 — dsh-better-sidebar, waited for through ctx.inject so a host that
  // loads it late still gets the tab (and the bottom workbench with it).
  assert.match(client, /ctx\.inject\(\['betterSidebar'\]/)
  assert.match(client, /betterSidebar\.registerTab\(\{/)
  // Door 2 — DSH's own right-sidebar seats, for a host running this plugin
  // alone. Both doors can never be open at once.
  // The native seats WAIT for their services (v0.5.3): the old synchronous
  // ctx.get() probe ran before ui-sidebar-right provided the registry on the
  // desktop app and on clean instances, then returned silently — no Git card,
  // no error. ctx.inject() re-registers the moment the services appear.
  assert.match(client, /ctx\.inject\(\['sidebarRightTabs', 'slots'\]/, 'native seats wait for their services')
  assert.match(client, /slots\.inject\('sidebar\.right\.pane\.tab'/)
  assert.match(client, /slots\.inject\('sidebar\.right\.pane\.tab\.title'/,
    'the native chip uses the host title seat instead of a bare label')
  assert.match(client, /hostedByBetterSidebar/)
  // The base can be disabled AT RUNTIME: cordis unloads the inject effect,
  // and the cleanup must fall back to the native seats (v0.5.2 — the panel
  // used to vanish until the next reload when better-sidebar was toggled
  // off in the plugin panel).
  assert.match(client, /return \(\) => \{/)
  assert.match(client, /hostedByBetterSidebar = false/)
  assert.match(client, /hostNatively\(\)\n\s*\}/)
  assert.match(client, /inject: \[\], apply/)
  // Door 3 — the conversation-area view tab (issue #8), beside 对话/轨迹: the
  // ui-conversation `conversation.view` slot, the same contract dsh-context
  // rides. ON by default; the row Config's `conversationTab` switch in the
  // settings card drives it live (register/unregister, no reload), and a host
  // without the row Config keeps the tab (no editor surface exists there).
  assert.match(client, /const CONVERSATION_VIEW_ID = 'git-board'/)
  assert.match(client, /const conversationTabEnabled = \(\) => \{/)
  assert.match(client, /return value !== false/, 'an absent or true field means the tab is shown')
  assert.match(client, /slots\.inject\('conversation\.view', \(\) => slots\.register\(/)
  assert.match(client, /name: 'conversation\.view', id: CONVERSATION_VIEW_ID, order: 30, locale: LOCALE_NS/)
  const viewSeat = client.slice(client.indexOf("slots.inject('conversation.view'"), client.indexOf("'dsh-git-board: conversation view tab'"))
  assert.ok(viewSeat.length > 0, 'the conversation view registration must stay sliceable')
  assert.doesNotMatch(viewSeat, /accepts:\s*\[/,
    'the Git tab renders no timeline, so it must not claim a tool-call/request focus kind')
  // The seat follows the setting live through the rail-config watchers.
  assert.match(client, /const unsubscribe = subscribeRailConfig\(sync\)/)
  const registrations = client.match(/registerTab\(/g) || []
  assert.equal(registrations.length, 1)
  // v0.14: TWO native tab types — the main panel (with its guide entry) and
  // the preview tab (guide-less by design: it opens itself from a diff verb,
  // it is not a start-page destination).
  const nativeTypes = client.match(/tabs\.register\(\{/g) || []
  assert.equal(nativeTypes.length, 2, 'two native tab types: the main panel and the preview tab')
  assert.match(client, /const NATIVE_PREVIEW_ID = 'dsh-git-board-preview'/)
  assert.match(client, /keepMounted: true/, 'the preview tab keeps its body across tab switches')
  assert.doesNotMatch(client, /NATIVE_PREVIEW_ID,\n\s*kind: NATIVE_PREVIEW_KIND,\n\s*title: \(\) => t\('preview\.title'\),\n\s*keepMounted: true,\n\s*guide:/,
    'the preview tab carries no guide entry (it is not a start-page destination)')
  const slotSeats = client.match(/slots\.register\(/g) || []
  assert.equal(slotSeats.length, 7, 'seven keyed-slot seats: native pane, preview pane, native chip title, preview chip title, settings card, settings section, conversation view')
})

test('host half is an ESM cordis plugin with argv-only git calls', () => {
  assert.match(host, /export const name = 'dsh-git-board'/)
  assert.match(host, /export const inject = \['webServer'\]/)
  assert.match(host, /export function apply\(ctx\)/)
  assert.match(host, /ctx\.webServer\.register\(\{ kind: 'prefix', path: ROUTE_PREFIX/)
  assert.match(host, /spawn\(gitBinary\(\), args, \{\s*cwd/)
  assert.doesNotMatch(host, /(^|[^.\w])exec\(/m, 'no shell exec')
  assert.doesNotMatch(host, /execSync\(|shell:\s*true/, 'no shell exec / shell:true')
  assert.doesNotMatch(host, /from '(?!node:|\.\.?\/)/, 'host half may only import node: builtins or its own relative modules')
})

test('host half keeps the destructive-confirm guards', () => {
  for (const needle of [
    'push requires confirm: true',
    'hard reset requires confirm: true',
    'force delete requires confirm: true',
    'discarding untracked files requires confirm: true',
    'dropping a stash requires confirm: true',
  ]) {
    assert.ok(host.includes(needle), 'missing guard: ' + needle)
  }
})

test('host half exposes the method table the client calls', () => {
  const methods = ['summary', 'changes', 'stats', 'branches', 'log', 'me', 'merge-point', 'commitDetail', 'diff', 'compare', 'repos', 'openRepo', 'stage', 'unstage', 'discard', 'gitignoreAdd', 'commit', 'checkout', 'branchCreate', 'branchRename', 'branch-upstream', 'branchDelete', 'worktreeAdd', 'worktreeRemove', 'worktreePrune', 'merge', 'mergeAbort', 'rebase', 'cherryPick', 'revert', 'reset', 'fetch', 'pull', 'push', 'stashList', 'stashPush', 'stashApply', 'stashDrop', 'tagCreate', 'tagDelete', 'tagDeleteRemote', 'pushTags', 'clone', 'repoInit', 'repoRemoveGit', 'gitLogs', 'remoteAdd', 'remoteRemove', 'branchDeleteRemote', 'rebaseAbort', 'stashClear', 'undoList', 'undoApply', 'version', 'diagnostics', 'conflictGet', 'conflictSave', 'conflictTake', 'conflictContinue', 'conflictAbort', 'conflictResolveAi', 'rollbackStatus', 'rollbackToPoint', 'rollbackRestore', 'rollbackTurnFiles', 'rollbackTurnDiff', 'rollbackDelete', 'rollbackClear', 'rollbackInventory', 'rollbackRestoreFiles', 'rollbackConfigGet', 'rollbackConfigSet']
  for (const method of methods) {
    if (method === 'merge-point') { assert.match(host, /^  'merge-point': mergePoint,$/m, 'host method missing: merge-point'); continue }
    if (method === 'branch-upstream') { assert.match(host, /^  'branch-upstream': branchUpstream,$/m, 'host method missing: branch-upstream'); continue }
    assert.match(host, new RegExp('^  ' + method + ',$', 'm'), 'host method missing: ' + method)
  }
  for (const call of client.match(/request\('([a-zA-Z]+)'/g) || []) {
    const method = call.slice(call.indexOf("'") + 1, call.length - 1)
    assert.ok(methods.includes(method), 'client calls an unregistered method: ' + method)
  }
})

test('undo-to-point UI injects a per-message action, confirmation/error feedback, composer fill and persistent hide guard', () => {
  assert.match(client, /function RollbackPointAction\(props\) \{/, 'the per-message action component must exist')
  assert.match(client, /rollbackSlots\.inject\('conversation\.chat\.user-actions', \(\) => rollbackSlots\.register\(/,
    'the action rides the official user-message action list slot')
  assert.match(client, /name: 'conversation\.chat\.user-actions', id: ROLLBACK_POINT_SLOT_ID, order: 20, locale: LOCALE_NS/,
    'the action slot registration carries a stable id and locale')
  assert.match(client, /className: 'board-rw-point'/, 'the action renders an icon button in the message action row')
  assert.match(client, /title: label,[\s\S]*?'aria-label': label,/, 'the icon button has a tooltip/label')
  assert.match(client, /request\('rollbackToPoint', \{ sessionId: sessionId, messageId: messageId \}\)/,
    'confirming calls the precise rollback host method for this message')
  assert.match(client, /data-rollback-confirm/, 'the action opens a confirmation popover')
  assert.match(client, /role: 'alert'/, 'rollback failures render an alert in the confirmation popover')
  assert.match(client, /setRollbackHiddenTurns\(sessionId, hidden\)/, 'a successful rollback hides the returned turns')
  assert.match(client, /fillComposerDraft\(ctx, sessionId, typeof result\.text === 'string' \? result\.text : ''\)/,
    'the target message text is put back into the composer')
  assert.match(client, /function fillComposerDraft\(ctx, sessionId, text\) \{[\s\S]*?input\.setDraft\(/,
    'the composer fill uses the SessionInput draft facade')
  assert.match(client, /function RollbackVisibilityGuard\(props\) \{[\s\S]*?request\('rollbackStatus', \{ sessionId: sessionId \}\)/,
    'the reload guard fetches persisted hidden turns')
  assert.match(client, /name: 'conversation\.input\.left', id: ROLLBACK_VISIBILITY_SLOT_ID, order: 21, locale: LOCALE_NS/,
    'the guard mounts with the conversation composer row')
  assert.match(client, /querySelectorAll\('\[data-chat-flow\] \[data-chat-turn\]'\)/,
    'rendered conversation rows are matched by their turn number')
  assert.match(client, /\[data-board-rewound="1"\]\{display:none!important\}/,
    'hidden turns are removed from the rendered page')
  assert.match(client, /\.board-rw-confirm\{position:absolute;/, 'the confirmation popover stays positioned inside the host flow')
  assert.match(client, /ctx\.effect\(\(\) => installRollbackVisibility\(\), 'dsh-git-board: rollback visibility'\)/,
    'the visibility observer is installed and disposed with the plugin')
  assert.doesNotMatch(client, /window\.fetch\s*=/, 'rollback must not monkey-patch host fetch routes')
  for (const key of ['rollback.toPoint', 'rollback.confirm', 'rollback.confirmDetail', 'rollback.confirmOk', 'rollback.cancel', 'rollback.busy', 'rollback.failed']) {
    assert.equal((client.match(new RegExp("'" + key.replace(/\./g, '\\.') + "':", 'g')) || []).length, 2,
      '21 dictionaries carry ' + key)
  }
})

test('composer row is compacted and locked to one line at narrow widths', () => {
  assert.match(client, /rowNode\.setAttribute\('data-dsh-git-plus-row', ''\)/, 'the measured composer row is tagged for the layout override')
  assert.match(client, /\[data-dsh-git-plus-row\]\{flex-wrap:nowrap!important;column-gap:8px!important\}/, 'the row never wraps into a second line')
  assert.match(client, /\[data-dsh-git-plus-tools\] > :not\(\[data-dsh-git-plus-slot\]\):not\(\.board-cs-root\)\{flex-shrink:0!important\}/, 'sibling controls like the permission button never shrink under the Git pill')
  assert.match(client, /parent\.hasAttribute\('data-dct-row'\) === true/, 'the row is recognised after dsh-composer-toolbar locks it to nowrap')
  assert.match(client, /parent\.querySelector\('button\[class\*="primary"\]'\) !== null/, 'the row is found by its primary action, not only by host wrapping')
  assert.match(client, /measureComposerAvailableWidth\(rowNode, root\)/, 'available width is measured after subtracting visible sibling controls')
  assert.match(client, /composerBudgetOf\(avail, metricsRef\.current\)/, 'density tier and name budgets follow the remaining space')
  assert.match(cssRule('.board-cs-root'), /flex:0 1 auto;max-width:var\(--board-cs-max-w,100%\)/, 'the Git pill can shrink within its available budget')
  assert.match(cssRule('.board-cs-context'), /background:transparent/, 'the Git context group has no default fill')
  assert.match(cssRule('.board-cs-segment'), /padding:0 4px/, 'Git trigger hit areas are narrower than the old 7px padding')
  assert.doesNotMatch(client, /data-density="narrow"\] \.board-cs-repo\{display:none\}/, 'the narrow tier keeps the repository selector available')
  assert.match(client, /\.board-cs-root\[data-density="narrow"\] \.board-cs-repo-name\{display:none\}/, 'only the repo name is hidden on narrow rows')
  assert.match(client, /\.board-cs-root\[data-density="compact"\] \.board-cs-repo-name,\.board-cs-root\[data-density="compact"\] \.board-cs-branch,/, 'compact tier merges repo and branch into one icon button when remaining space is tiny')
  assert.doesNotMatch(client, /data-density="medium"\] \.board-cs-repo-name/, 'the medium tier keeps the repository name visible')
  assert.match(client, /:not\(\[data-density="wide"\]\) \.board-cs-unit\{display:none\}/, 'the changed unit appears only on wide rows')
})

test('composer repo and branch icons use Lucide geometry with bundled ISC attribution', () => {
  assert.match(client, /branch: \{ viewBox: '0 0 24 24', weight: 2, paths: \['M15 6a9 9 0 0 0-9 9V3', \{ circle: \[18, 6, 3\] \}, \{ circle: \[6, 18, 3\] \}\] \}/)
  assert.match(client, /repo: \{[\s\S]*?'M18 19a5 5 0 0 1-5-5v8'[\s\S]*?\{ circle: \[13, 12, 2\] \}[\s\S]*?\{ circle: \[20, 19, 2\] \}/)
  assert.match(client, /branchCreate: \{[\s\S]*?'M18 15v6', 'M21 18h-6'/)
  assert.match(client, /E\('circle', \{ key: index, cx: path\.circle\[0\], cy: path\.circle\[1\], r: path\.circle\[2\] \}\)/, 'Lucide circle nodes are rendered as SVG circles')
  assert.match(client, /E\(Icon, \{ name: 'repo', size: 16 \}\)/, 'the composer repository trigger uses the clear 16px folder-git glyph')
  assert.match(client, /E\(Icon, \{ name: 'branch', size: 16 \}\)/, 'the composer branch trigger uses the 16px Lucide git-branch glyph')
  assert.ok(exists('THIRD_PARTY_NOTICES.md'))
  const notice = read('THIRD_PARTY_NOTICES.md')
  assert.match(notice, /ISC License/)
  assert.match(notice, /Lucide Icons/)
  assert.match(notice, /folder-git-2/)
})

test('slow loads name the stuck phase and the git child (load trace)', () => {
  // The strip is deliberately late and bounded: a normal <2s open never sees
  // it, and once shown it polls the host once a second, never in parallel.
  assert.match(client, /const LOAD_TRACE_SLOW_MS = 2000/)
  assert.match(client, /const LOAD_TRACE_POLL_MS = 1000/)
  assert.match(client, /request\('diagnostics'/)
  assert.match(client, /role: 'progressbar'/)
  for (const phase of ['repos', 'fetch', 'summary', 'stats', 'branches', 'log']) {
    assert.ok(client.includes(phase + ": 'load.") || client.includes("'" + phase + "'"), 'missing trace phase: ' + phase)
  }
  // The state machine only settles the trace it still owns.
  assert.match(client, /if \(traceRef\.current !== trace\) return/)
  assert.ok(client.includes("beginTrace('repos', false)"), 'the cold repository scan opens a trace')
  assert.ok(client.includes("refresh({ trace: true })"), 'the first panel load opens a trace')
  // Nothing from argv reaches the UI: the host keeps only the subcommand.
  assert.match(host, /const command = typeof args\[0\] === 'string'/)
  assert.match(host, /activeGit\.set\(id, \{ id, cwd, command, startedAt: Date\.now\(\) \}\)/)
  assert.equal((host.match(/endGitCall\(callId\)/g) || []).length, 3, 'timeout, error and close all settle the registry')
  assert.match(host, /^  diagnostics,$/m, 'diagnostics is a registered read method')
})

test('history scope and merge modes follow issue #25', () => {
  // Scope: the client maps '*' to a host BOOLEAN, and the host turns that into
  // --branches --remotes — never a caller-supplied list of refs.
  assert.ok(client.includes("if (browseRev === '*') payload.allBranches = true"), 'client must map the all-branches scope')
  assert.ok(host.includes("if (payload.allBranches === true) args.push('--branches', '--remotes')"), 'host must widen the log to every branch + remote')
  assert.ok(client.includes("label: t('history.scope')"), 'history must expose the scope filter')
  assert.ok(client.includes('branches: branches, scope: browseRev, onScopeChange: setHistoryScope'), 'the panel must hand branches + scope to the list')
  // Merge: both entry points open the mode dialog; the flag pair is exact.
  assert.ok(client.includes('function MergeDialog(props) {'), 'merge must ask for a mode')
  assert.equal((client.match(/run\('merge', \{ branch: entry\.name \}\)/g) || []).length, 0, 'no merge entry may skip the mode dialog')
  assert.ok(client.includes("else if (mode === 'noCommit') { payload.noFf = true; payload.noCommit = true }"), '--no-commit must ride with --no-ff')
  assert.ok(host.includes("if (payload.noCommit === true) args.push('--no-commit')"), 'host must pass --no-commit')
  // A stopped merge needs a way out; the abort is a write method like rebaseAbort.
  assert.ok(host.includes('async function mergeAbort(payload) {'), 'host must offer mergeAbort')
  assert.ok(WRITE_METHODS.has('merge') && WRITE_METHODS.has('mergeAbort') && WRITE_METHODS.has('rebase'), 'mergeAbort must join the write queue')
  assert.ok(client.includes("run: () => { void run('mergeAbort', {}) }"), 'the more menu must expose Abort merge')
})

test('host half serialises writes and refuses the dangerous cases', () => {
  for (const needle of [
    'const WRITE_METHODS = new Set(',
    'function withRepoLock(key, work) {',
    "const PROTECTED_BRANCHES = new Set(['main', 'master', 'trunk'])",
    "refusing to delete the checked-out branch",
    "'deleting \"' + name + '\" requires confirm: true'",
    "new PanelError('branch-unmerged'",
    'function pushUndo(root, entry) {',
    'async function operationOf(root) {',
  ]) {
    assert.ok(host.includes(needle), 'missing safety guard: ' + needle)
  }
  // '.' would wipe every untracked file at once; the panel only ever discards
  // explicit paths, so the root is filtered out before git sees it.
  assert.ok(host.includes("entry !== '.' && entry !== './'"), 'discard must not accept the repository root')
  // Checkpoint management writes join the queue; reading the policy stays read-only.
  for (const method of ['rollbackDelete', 'rollbackClear', 'rollbackRestoreFiles', 'rollbackConfigSet']) {
    assert.ok(WRITE_METHODS.has(method), 'checkpoint management write missing: ' + method)
  }
  for (const method of ['rollbackConfigGet', 'rollbackStatus', 'rollbackInventory', 'undoList', 'conflictGet', 'stashList']) {
    assert.ok(WRITE_METHODS.has(method) === false, method + ' is read-only and stays out of WRITE_METHODS')
  }
})

test('client half offers an undo toast and a safe confirm', () => {
  for (const needle of [
    'function ToastStack(props) {',
    "actionLabel: t('toast.undo'),",
    "request('undoApply'",
    'function isProtectedBranch(name) {',
    'requireText: guarded ? dialog.name : undefined,',
    "result.error.code === 'branch-unmerged'",
    "kind: 'deleteBranchForce'",
    "t('delete.unmerged')",
  ]) {
    assert.ok(client.includes(needle), 'missing client guard: ' + needle)
  }
  // Destructive dialogs must not open with focus on the red button.
  assert.match(client, /cancelRef\.current\.focus\(\)/, 'confirm dialog must focus cancel')
})

test('a discard is reversible through the same undo stack', () => {
  // Overwriting the working tree is a destructive action like any other: the
  // host snapshots the bytes first, and says so honestly when it cannot.
  for (const needle of [
    'async function snapshotForUndo(root, paths) {',
    'async function snapshotState(root, files) {',
    "kind: 'discard'",
    'undoBlocked: true',
    'UNDO_MAX_SNAPSHOT_BYTES',
  ]) {
    assert.ok(host.includes(needle), 'missing host guard: ' + needle)
  }
  for (const needle of [
    "t('toast.discarded')",
    'data.undoBlocked === true',
    "'undo.discard'",
    'void discardChanges(item, group)',
    "id: 'discard', icon: 'undo', tone: 'danger', label: t('action.discard'), danger: true, run: () => setDialog({ kind: 'discard', item: item, group: group })",
  ]) {
    assert.ok(client.includes(needle), 'missing client guard: ' + needle)
  }
  assert.equal(client.includes("disabled: group === 'untracked'"), false,
    'an untracked file is discardable too — the host already understands clean -fd and undo')
  assert.match(client, /dialog\.group === 'untracked'\s*\? fill\(t\('discard\.untracked\.confirm'\)/, 'the untracked confirm text is still selected by group')
})

test('the dock actions exist only where the right sidebar can perform them', () => {
  // The official right sidebar is read at RENDER time: ctx.get('sidebarRight')
  // returns undefined while ui-sidebar-right has not mounted yet (measured on
  // 0.1.7-rc.2), and a host running dsh-better-sidebar or an old host has none at
  // all. Missing service = no buttons, no error.
  const start = client.indexOf('/* ---- dock action core')
  const end = client.indexOf('/* ---- end dock action core')
  assert.ok(start >= 0 && end > start, 'the dock action core must keep its markers')
  const core = new Function(client.slice(start, end)
    + '\nreturn { dockFaceOf: dockFaceOf, dockActionState: dockActionState }')()

  const service = { float: () => {}, dock: () => {}, split: () => {}, toggleFullscreen: () => {} }
  assert.equal(core.dockFaceOf(null), null, 'no ctx means no dock actions')
  assert.equal(core.dockFaceOf({ get: () => undefined }), null, 'a host without sidebarRight degrades silently')
  assert.equal(core.dockFaceOf({ get: () => { throw new Error('late service') } }), null, 'a throwing ctx.get must not escape')
  assert.equal(core.dockFaceOf({ get: () => ({ float: () => {} }) }), null, 'half a service is not a service')
  assert.equal(core.dockFaceOf({ get: () => service }), service)

  const off = core.dockActionState(null, null)
  assert.deepEqual([off.wired, off.float, off.split, off.fullscreen], [false, false, false, false],
    'an unwired panel offers none of the dock actions')
  const docked = core.dockActionState({ service: service, tabId: 'tab3', paneId: 'pane1' }, null)
  assert.deepEqual([docked.wired, docked.float, docked.split, docked.fullscreen, docked.floating], [true, true, true, true, false])
  const floating = core.dockActionState({ service: service, tabId: 'tab3', paneId: 'float4' }, 'float4')
  assert.deepEqual([floating.float, floating.split, floating.floating], [true, false, true],
    'a floating panel can be docked back, but not split again')
  assert.equal(core.dockActionState({ service: service, tabId: '' }, null).wired, false, 'a tab without an id is not floatable')
})

test('the tree toggle is reachable again after it was folded', () => {
  // treeOpen is persisted, so a header button that only rendered while the tree
  // was OPEN left a folded tree with no way back (a workspace could only be
  // repaired by clearing localStorage). The header button is two-way now, and the
  // rail carries the action for the chromes that have no header button. v0.26.1
  // moved it into the shared tab-strip builder (compact passes withTree=true).
  const bar = client.slice(client.indexOf("className: 'board-split-tabs'"), client.indexOf("className: 'board-split-tabs'") + 1800)
  assert.match(bar, /'data-action': 'tree'/, 'the compact header keeps a tree control')
  assert.match(bar, /onClick: \(\) => foldTree\(!treeOpen\)/, 'and it toggles BOTH ways')
  assert.match(bar, /'aria-pressed': treeOpen \? 'true' : 'false'/)
  assert.match(bar, /E\(Icon, \{ name: treeOpen \? 'eye' : 'eyeOff' \}\)/, 'the icon distinguishes the two states')
  assert.doesNotMatch(client, /treeOpen \? E\('button'/, 'no chrome may render its tree control only while the tree is open')

  const specs = client.slice(client.indexOf('const RAIL_SPECS = ['), client.indexOf('const RAIL_IDS ='))
  for (const id of ['tree', 'worktrees', 'float', 'split', 'fullscreen']) {
    assert.match(specs, new RegExp("\\{ id: '" + id + "'"), 'RAIL_SPECS must carry the ' + id + ' action')
  }
  assert.match(client, /const RAIL_VIEW_IDS = \['changes', 'tree', 'worktrees', 'float', 'split', 'fullscreen'\]/,
    'view actions must stay clickable while a git command runs')
  // A linked worktree is a root the workspace scan never listed; opening one
  // used to leave the top bar naming the primary checkout.
  assert.match(client, /headerRepos = repoOptions\.concat\(\[\{/,
    'the current root stays a header option even when the workspace scan does not know it')
  assert.match(client, /repo\.path === repoRoot && branches !== null \? Object\.assign\(\{\}, repo, \{ branch: branches\.branch \}\) : repo/,
    'the repo label follows the live HEAD after a checkout instead of the branch the scan listed')
  assert.match(client, /t: t, repos: headerRepos, value: repoRoot/,
    'the repo switcher reads the header options, not the raw scan')
  assert.match(client, /body-worktrees/,
    'the worktree view has its own body class for the layout probe and styles')
  assert.match(client, /action\.available !== false/, 'an action this mount cannot perform is not rendered at all')
})

test('the native chips carry the plugin glyph next to the label', () => {
  const titles = client.slice(client.indexOf('function NativeTitle(props) {'), client.indexOf('function NativePreviewPanel(props) {'))
  assert.match(titles, /board-tab-title-icon/, 'the glyph sits in a non-shrinking wrapper')
  assert.match(titles, /E\(Icon, \{ name: 'commit', size: 16 \}\)/, 'the Git chip leads with the commit glyph')
  assert.match(titles, /E\(Icon, \{ name: 'diff', size: 16 \}\)/, 'the preview chip leads with the diff glyph')
  assert.match(titles, /props\.useTabInfo\(\)/, 'the label comes from the live tab, not a stale title string')
  assert.match(titles, /props\.t\('title'\)/, 'a missing tab answer still falls back to the translated title')
  assert.match(titles, /props\.t\('preview\.title'\)/, 'the preview fallback is its own translated title')
})

test('non-Git workspaces switch to the compact Session History checkpoint view', () => {
  // Only a completed scan that found no checkout enters the standalone mode.
  assert.match(client, /const nonGitWorkspace = repoState !== null && Array\.isArray\(repoState\.repos\)\s*\n\s*&& repoState\.repos\.length === 0 && repoRoot === null/,
    'standalone mode waits for a completed scan and binds no repository root')
  assert.match(client, /else if \(nonGitWorkspace === true\) \{\s*\n\s*body = standaloneBody/,
    'the body switches to the checkpoint-only view before the all-repos overview')
  // Header: title + rescan button that bumps the repos effect tick.
  const header = client.slice(client.indexOf('const standaloneHeader ='), client.indexOf('const standaloneDiffPane ='))
  assert.match(header, /board-standalone-title' \}, t\('checkpoints\.standaloneTitle'\)\)/, 'thin header names the checkpoint view')
  assert.match(header, /'data-action': 'session-history-refresh'/, 'thin header carries its own rescan button')
  assert.match(header, /setRepoScanBusy\(true\); setTick\(\(value\) => value \+ 1\)/, 'refresh re-runs repository discovery so a later git init flips back')
  assert.match(header, /E\(Icon, \{ name: 'refresh', size: 14 \}\)/, 'refresh uses the existing refresh glyph')
  // Git-only chrome is hidden while nonGitWorkspace is true.
  assert.match(client, /nonGitWorkspace === true \? standaloneHeader : topBar/, 'the Git top bar is replaced by the thin header')
  assert.match(client, /nonGitWorkspace === true \? null : opbar/, 'branch/history/stash operation bar is hidden')
  assert.match(client, /nonGitWorkspace === true \? null : E\(LoadTrace/, 'Git load trace is hidden')
  assert.match(client, /nonGitWorkspace === true \? null : detailOverlay/, 'commit detail drawer is hidden')
  assert.match(client, /nonGitWorkspace === true \? null : overlays/, 'Git menus/dialogs are hidden')
  // Checkpoints load in standalone mode even when the Git changes tab was active.
  assert.match(client, /if \(changesMode === 'checkpoints' \|\| nonGitWorkspace === true\) void loadCheckpoints\(\)/,
    'checkpoints load for the standalone view without opening the Git changes tab')
  // The repo-wide scope is relabelled to this directory and the stage button disappears.
  assert.match(client, /t\(nonGitWorkspace === true \? 'checkpoints\.scope\.workspace' : 'checkpoints\.scope\.repo'\)/,
    'standalone scope names the directory instead of a repository')
  assert.match(client, /summary === null \|\| nonGitWorkspace === true \? null : E\('button', \{[\s\S]{0,240}?stageCheckpointTurn\(cp\)/,
    'the stage-turn button is omitted where there is no Git index')
  // The inline checkpoint diff is rendered inside the standalone body too.
  assert.match(client, /const standaloneDiffPane = diffPaneOf\(true\)/, 'the standalone view reuses the existing inline diff pane')
  assert.match(client, /className: 'board-standalone-diff' \}, standaloneDiffPane\)/, 'the checkpoint diff preview is rendered in the standalone body')
  assert.match(client, /const query = useSession === true\s*\n\s*\? \{ sessionId: checkpointsSessionId, scope: 'session', cwd: rollbackCwd \}/,
    'session-scope rollbackStatus carries the workspace cwd too')
  assert.match(client, /const rollbackCwd = typeof repoRoot === 'string' && repoRoot !== ''\s*\n\s*\? repoRoot\s*\n\s*: \(typeof scope\.cwd === 'string' && scope\.cwd !== '' \? scope\.cwd : undefined\)/,
    'without a repository root checkpoint calls fall back to scope.cwd, never an empty repo.path')
})

test('the native title follows the non-Git checkpoint mode live', () => {
  assert.match(client, /const standaloneStore = \(\(\) => \{[\s\S]{0,700}?const keyOf = \(sessionId, cwd\) =>/, 'a lightweight store keys mode by session and workspace')
  const titles = client.slice(client.indexOf('function NativeTitle(props) {'), client.indexOf('function NativePreviewPanel(props) {'))
  assert.match(titles, /standaloneStore\.subscribe\(/, 'the title chip subscribes to mode changes')
  assert.match(titles, /standaloneStore\.has\(scope\.sessionId, scope\.cwd\)/, 'the title reads its own session/workspace key')
  assert.match(titles, /props\.t\('checkpoints\.standaloneTitle'\)/, 'non-Git mode retitles the tab to Session History')
  assert.match(titles, /E\(Icon, \{ name: 'recent', size: 16 \}\)/, 'non-Git mode swaps to the clock glyph')
  assert.match(titles, /E\(Icon, \{ name: 'commit', size: 16 \}\)/, 'the Git mode keeps the commit glyph')
  const panel = client.slice(client.indexOf('function Panel(props) {'), client.indexOf('function copyText(text) {'))
  assert.match(panel, /standaloneStore\.set\(sessionId, cwd, nonGitWorkspace === true\)/, 'the panel publishes its standalone mode')
  assert.match(panel, /return \(\) => \{ standaloneStore\.set\(sessionId, cwd, false\) \}/, 'unmount/session switch clears the published mode')
})

test('every dictionary carries the standalone checkpoint copy (ZH + EN)', () => {
  const zh = client.slice(client.indexOf('const ZH = {'), client.indexOf('const EN = {'))
  const en = client.slice(client.indexOf('const EN = {'), client.indexOf('const LOCALES = {'))
  for (const [key, value] of [
    ['checkpoints.standaloneTitle', '会话记录'],
    ['checkpoints.scope.workspace', '本目录全部'],
    ['checkpoints.emptyWorkspace', '本目录还没有对话检查点'],
    ['checkpoints.clearConfirmWorkspace', '清空本目录的全部检查点？此操作不可撤销。'],
  ]) {
    assert.ok(zh.includes("'" + key + "': '" + value + "'"), 'ZH is missing ' + key)
    assert.ok(en.includes("'" + key + "': '"), 'EN is missing ' + key)
  }
  assert.ok(en.includes("'checkpoints.standaloneTitle': 'Session History'"), 'EN standalone title is Session History')
  assert.ok(en.includes("'checkpoints.scope.workspace': 'All in this directory'"), 'EN standalone scope names the directory')
  const occurrences = client.split("'checkpoints.standaloneTitle'").length - 1
  assert.ok(occurrences >= 3, 'standaloneTitle ships in both dictionaries and the UI')
})

test('the dock actions are wired on the native seat only', () => {
  // Door 2 (the native right-sidebar seat) owns a sidebarRight tab id; door 1
  // (dsh-better-sidebar) does not, and floating a foreign tab id is not a thing.
  assert.match(client, /readDockInfo\(props\.useTabInfo, props\.ctx\)/, 'the native seat reads its own tab identity')
  const better = client.slice(client.indexOf('betterSidebar.registerTab({'), client.indexOf('dsh-git-board: Git tab'))
  assert.doesNotMatch(better, /dock:/, 'the better-sidebar door must not wire dock actions')
  assert.match(client, /try \{ info = useTabInfo\(\) \} catch \(error\) \{ void error \}/,
    'the slot reader throws until the tab is committed; a missing answer is a missing button')
  assert.match(client, /node\.closest\('\[data-dockkit-float\]'\)/, 'the float state comes from the float layer marker')
})

test('every shipped dictionary carries the same key set as zh', () => {
  // A locale block is preceded by a /* locale: <tag> */ marker, so the blocks
  // can be sliced without parsing the file. Equality matters because a key
  // missing from a third language falls back to English at lookup time — a
  // silent half-translated panel, which is exactly what this catches.
  //
  // Each block is cut at its OWN closing brace: the text after the last
  // dictionary is ordinary code, and a perfectly innocent `'data-action': 'tree',`
  // in a component reads exactly like a dictionary entry to a line scanner.
  const keyLines = (segment) => [...segment.matchAll(/^ +'([^']+)': '/gm)].map((match) => match[1]).sort()
  const bodyOf = (segment) => {
    const start = segment.indexOf('{')
    let depth = 0
    for (let index = start; index < segment.length; index += 1) {
      if (segment[index] === '{') depth += 1
      else if (segment[index] === '}') {
        depth -= 1
        if (depth === 0) return segment.slice(start, index + 1)
      }
    }
    throw new Error('unterminated dictionary')
  }
  const zhSegment = client.slice(client.indexOf('const ZH = {'), client.indexOf('const EN = {'))
  const enSegment = client.slice(client.indexOf('const EN = {'), client.indexOf('const LOCALES = {'))
  const zhKeys = keyLines(zhSegment)
  const enKeys = keyLines(enSegment)
  assert.ok(zhKeys.length >= 140, 'the zh dictionary looks truncated: ' + zhKeys.length)
  assert.deepEqual(enKeys, zhKeys, 'dictionary en does not match the zh key set')

  const parts = client.split('/* locale: ')
  for (let index = 1; index < parts.length; index += 1) {
    const tag = parts[index].slice(0, parts[index].indexOf(' */'))
    assert.deepEqual(keyLines(bodyOf(parts[index])), zhKeys, 'dictionary ' + tag + ' does not match the zh key set')
  }
})

test('changelog tracks the current version', () => {
  // A release bumps the version and adds its dated heading; an unreleased change
  // (a pull request on someone else's fork) keeps the released version and parks
  // its entry under `## Unreleased`, so the PR never claims a version the
  // maintainer has not published. Either way the newest entry is on top.
  const first = changelog.slice(changelog.indexOf('\n## ') + 1).split('\n')[0]
  if (first === '## Unreleased') {
    assert.match(changelog, new RegExp('^## v' + pkg.version.replace(/\./g, '\\.') + ' — \\d{4}-\\d{2}-\\d{2}$', 'm'),
      'the released version keeps its dated heading below the unreleased one')
  } else {
    assert.match(changelog, new RegExp('^## v' + pkg.version.replace(/\./g, '\\.') + ' — \\d{4}-\\d{2}-\\d{2}$', 'm'))
  }
  assert.ok(exists('README.md') && exists('README_EN.md') && exists('AGENTS.md'))
})

test('markdown stays well-formed: fences paired, files newline-terminated', () => {
  // 2026-09-14: README 的 8 个代码围栏被写成「反引号 + @」,GitHub 上「安装」整段错乱。
  // README 是别人看到的第一屏,在这之前没有任何测试看着它。
  const fence = '`'.repeat(3)
  for (const name of ['README.md', 'README_EN.md', 'CHANGELOG.md', 'AGENTS.md']) {
    const lines = read(name).split('\n')
    assert.ok(!lines.some((line) => line.startsWith('`@')), name + ' has a half-typed fence')
    assert.ok(read(name).endsWith('\n'), name + ' must end with a newline')
    const fences = lines.filter((line) => line.startsWith(fence))
    assert.equal(fences.length % 2, 0, name + ' has an unpaired code fence')
    for (const line of fences) {
      assert.match(line, /^`{3,4}[a-zA-Z0-9]*$/, name + ' has a malformed fence: ' + line)
    }
  }
})
test('client half exposes t(key), never the raw dictionary object', () => {
  assert.match(client, /const t = translatorOf\(ctx\)/, 't must be a live lookup function')
  assert.match(client, /function translatorOf\(ctx\) \{/, 'the live lookup itself must exist')
  assert.match(client, /function dictionaryFor\(active\)/, 'locale tags must resolve through dictionaryFor')
  assert.match(client, /locale\.subscribe\(/, 'the panel must repaint on a live language switch')
  assert.doesNotMatch(client, /const t = dictionaryOf\(/, 't must not be the dictionary itself')
  assert.doesNotMatch(client, /const dict = dictionaryOf\(ctx\)/, 'the dictionary must not be captured once at activation')

  const block = (name) => {
    const start = client.indexOf('const ' + name + ' = {')
    assert.ok(start >= 0, name + ' dictionary missing')
    let depth = 0
    for (let index = client.indexOf('{', start); index < client.length; index += 1) {
      if (client[index] === '{') depth += 1
      else if (client[index] === '}') {
        depth -= 1
        if (depth === 0) return client.slice(start, index + 1)
      }
    }
    throw new Error('unterminated ' + name)
  }

  const keys = new Set()
  for (const match of client.matchAll(/\bt\('([^']+)'\)/g)) keys.add(match[1])
  assert.ok(keys.size >= 30, 'expected many looked-up keys, saw ' + keys.size)
  for (const name of ['ZH', 'EN']) {
    const text = block(name)
    for (const key of keys) {
      assert.ok(text.includes("'" + key + "':"), name + ' is missing the key ' + key)
    }
  }
})

/* ---------------------------------------------------------------------------
 * Draggable panes (issue #5).
 *
 * The sizing core sits between two markers as a PURE block (no window, no DOM,
 * no React), so these tests slice it out and drive the real implementation —
 * a re-implemented clamp in the test would only ever agree with itself.
 * ------------------------------------------------------------------------- */

function paneCore() {
  const start = client.indexOf('/* ---- pane sizing core')
  const end = client.indexOf('/* ---- end pane sizing core')
  assert.ok(start >= 0 && end > start, 'the pane sizing core must keep its markers')
  const exported = 'return { PANES_KEY: PANES_KEY, PANE_LIMITS: PANE_LIMITS, PANE_DEFAULTS: PANE_DEFAULTS,'
    + ' PANE_CHROME_KEYS: PANE_CHROME_KEYS, PANE_BUCKETS: PANE_BUCKETS, PANE_GUTTER_PX: PANE_GUTTER_PX,'
    + ' PANE_MAIN_FLOOR_PX: PANE_MAIN_FLOOR_PX,'
    + ' panBucket: panBucket, normalizePanes: normalizePanes, withPaneRatio: withPaneRatio, paneGeometry: paneGeometry, samePaneSizes: samePaneSizes }'
  return new Function(client.slice(start, end) + '\n' + exported)()
}

test('pane sizes are stored per surface under one versioned key', () => {
  assert.match(client, /const PANES_KEY = 'dsh-git-board\.panes\.v1'/)
  assert.match(client, /localStorage\.getItem\(PANES_KEY\)/, 'reads must go through the versioned key')
  assert.match(client, /localStorage\.setItem\(PANES_KEY, JSON\.stringify\(normalizePanes\(config\)\)\)/,
    'writes must be normalised too, and wrapped in try/catch')

  const core = paneCore()
  // Six buckets: the bottom workbench and the right sidebar must never share a
  // remembered size, even when they run the same chrome.
  assert.deepEqual(core.PANE_BUCKETS, [
    'columns:wide', 'columns:tall', 'stack:wide', 'stack:tall', 'compact:wide', 'compact:tall',
  ])
  assert.equal(core.panBucket('stack', { width: 500, height: 900 }), 'stack:tall')
  assert.equal(core.panBucket('stack', { width: 900, height: 500 }), 'stack:wide')
  assert.equal(core.panBucket('compact', { width: 300, height: 300 }), 'compact:wide', 'a square panel is not tall')
})

test('normalizePanes drops unknown buckets, unknown keys and out-of-range ratios', () => {
  const core = paneCore()
  assert.deepEqual(core.normalizePanes(null), { treeOpen: true, panes: {} }, 'the tree stays open by default')
  assert.deepEqual(core.normalizePanes('nope'), { treeOpen: true, panes: {} })
  assert.deepEqual(core.normalizePanes({ panes: 7 }), { treeOpen: true, panes: {} })

  const clean = core.normalizePanes({
    treeOpen: false,
    panes: {
      'stack:tall': { tree: 0.3, changes: 'wide', diff: 0, ghost: 0.5 },
      'stack:wide': { tree: 1.2, changes: -0.1, diff: Number.NaN },
      'stack:tallish': { tree: 0.5 },
      bogus: { tree: 0.5 },
    },
  })
  assert.equal(clean.treeOpen, false, 'a folded tree is remembered')
  assert.deepEqual(clean.panes, { 'stack:tall': { tree: 0.3 } },
    'only finite ratios in (0, 1] on known keys survive')

  const one = core.withPaneRatio(clean, 'stack:tall', 'diff', 0.44)
  assert.deepEqual(one.panes['stack:tall'], { tree: 0.3, diff: 0.44 })
  assert.equal(one.treeOpen, false, 'the tree state rides along with the sizes')
  assert.deepEqual(core.withPaneRatio(one, 'stack:tall', 'diff', null).panes['stack:tall'], { tree: 0.3 },
    'a double-click reset removes the override')
  const emptied = core.withPaneRatio(core.withPaneRatio(one, 'stack:tall', 'tree', null), 'stack:tall', 'diff', null)
  assert.equal(emptied.panes['stack:tall'], undefined, 'an emptied bucket is not stored at all')
  assert.deepEqual(clean.panes['stack:tall'], { tree: 0.3 }, 'the update must not mutate its input')
})

test('the pane clamps hold at both ends and never shrink a pane below its own box', () => {
  const core = paneCore()
  const tall = { width: 500, height: 900 }

  // Nothing stored → no inline override at all: the stylesheet default (200px
  // tree, 290px changes, the percentage caps) keeps rendering as before.
  const fresh = core.paneGeometry('stack', tall, core.normalizePanes(null))
  assert.deepEqual(fresh.overrides, {})
  assert.equal(fresh.bucket, 'stack:tall')

  // Stored ratios become px, and every one of them obeys its own limits. With
  // 0.9 asked for all three, the lighter stacked defaults grow until the middle
  // pane reaches its 150px reserve: changes hits its own ceiling (460) first,
  // then tree takes what is left above the reserve (274).
  const stored = core.normalizePanes({ panes: { 'stack:tall': { tree: 0.9, changes: 0.9, diff: 0.9 } } })
  const geo = core.paneGeometry('stack', tall, stored)
  assert.equal(geo.overrides.changes, 630, 'the changes pane grows up to its 70% default / ceiling')
  assert.equal(geo.overrides.tree, 180, 'the tree stays at its default share when changes takes priority')
  assert.equal(geo.overrides.diff, undefined, 'the stacked chrome no longer splits a diff pane out (v0.26.1)')
  assert.equal(geo.limits.diff, undefined, 'and it announces no diff divider')
  assert.ok(tall.height - geo.overrides.tree - geo.overrides.changes - 2 * core.PANE_GUTTER_PX > 0,
    'the middle pane stays positive when both stacked panes ask to grow')

  // Tiny stored ratios clamp UP to the minimums, never to 0.
  const tiny = core.paneGeometry('stack', tall, core.normalizePanes({ panes: { 'stack:tall': { tree: 0.001, changes: 0.001 } } }))
  assert.equal(tiny.overrides.tree, core.PANE_LIMITS['stack:tree'].min)
  assert.equal(tiny.overrides.changes, core.PANE_LIMITS['stack:changes'].min)

  // A huge container still stops at the absolute maxima...
  const roomy = core.paneGeometry('columns', { width: 3000, height: 400 },
    core.normalizePanes({ panes: { 'columns:wide': { tree: 1, changes: 1 } } }))
  assert.equal(roomy.overrides.tree, core.PANE_LIMITS['columns:tree'].max)
  assert.equal(roomy.overrides.changes, core.PANE_LIMITS['columns:changes'].max)
  // ...and a container that cannot hold every default at once hands out what is
  // left, still leaving the middle pane its floor — no overflow.
  const fit = core.paneGeometry('columns', { width: 700, height: 400 },
    core.normalizePanes({ panes: { 'columns:wide': { tree: 1, changes: 1 } } }))
  assert.equal(700 - fit.overrides.tree - fit.overrides.changes - 2 * core.PANE_GUTTER_PX, core.PANE_MAIN_FLOOR_PX)

  // The 674px column of the reported bug (issue #5 follow-up): 200 + 290 + 240
  // cannot all hold, and the OLD ceiling (140) came out below the tree's own 201.
  // The ceiling now never goes below the box a pane already occupies, so the
  // first drag to the right can only GROW it.
  const boxes = { tree: 201, changes: 291 }
  const pinned = core.paneGeometry('columns', { width: 674, height: 482 }, core.normalizePanes(null), boxes)
  assert.equal(pinned.bucket, 'columns:wide')
  assert.ok(pinned.limits.tree.max > boxes.tree, 'the tree keeps room to grow (max ' + pinned.limits.tree.max + ' vs ' + boxes.tree + ')')
  assert.ok(pinned.limits.tree.max - boxes.tree >= 20, 'and it is a usable step, not a token pixel')
  assert.ok(pinned.limits.tree.max >= core.PANE_DEFAULTS['columns:tree'].px, 'the ceiling is never below the pane\'s own default')
  assert.ok(pinned.limits.tree.now === undefined || pinned.limits.tree.now <= pinned.limits.tree.max)
  assert.equal(674 - 2 * core.PANE_GUTTER_PX - pinned.limits.tree.max - boxes.changes, core.PANE_MAIN_FLOOR_PX,
    'the relaxed tier still keeps the middle pane its floor')

  // A folded tree frees its room instead of reserving it, and has no override.
  const folded = core.paneGeometry('stack', tall, core.normalizePanes({ treeOpen: false, panes: { 'stack:tall': { changes: 1 } } }))
  assert.equal(folded.overrides.tree, undefined)
  assert.equal(folded.overrides.changes, core.PANE_LIMITS['stack:changes'].max)
})

function paneStyleFor(layout, byWidth, key) {
  const start = client.indexOf('const paneStyle = (key) => {')
  const end = client.indexOf('\n      /* A divider is a control', start)
  assert.ok(start >= 0 && end > start, 'the actual inline pane style must be available')
  return new Function('paneLayout', 'paneByWidth', 'key', client.slice(start, end) + '\nreturn paneStyle(key)')(layout, byWidth, key)
}

function paneDragHarness(chrome, box, treeOpen, initial, borders) {
  const core = paneCore()
  const start = client.indexOf('const dragPane = (key, rawPx) => {')
  const end = client.indexOf('\n      /* One write per gesture', start)
  assert.ok(start >= 0 && end > start, 'the actual drag clamp must be available')
  const byWidth = chrome === 'columns'
  let measured = { ...initial }
  let sizes = measured
  const panesRef = { current: core.normalizePanes({ treeOpen }) }
  const drag = new Function('measurePanes', 'setPaneSizes', 'paneGeometry', 'chrome', 'paneBox', 'panesRef',
    'paneByWidth', 'commitPanes', 'withPaneRatio', 'samePaneSizes', client.slice(start, end) + '\nreturn dragPane')(
    () => ({ ...measured }), (update) => { sizes = update(sizes) }, core.paneGeometry, chrome, box, panesRef,
    byWidth, (next) => { panesRef.current = next }, core.withPaneRatio, core.samePaneSizes)
  const style = (key) => paneStyleFor(core.paneGeometry(chrome, box, panesRef.current, measured), byWidth, key)
  return {
    style,
    config: () => panesRef.current,
    reset(key) {
      panesRef.current = core.withPaneRatio(panesRef.current, core.panBucket(chrome, box), key, null)
      return style(key)
    },
    move(key, raw) {
      drag(key, raw)
      const inline = style(key)
      const axis = key === 'diff' || !byWidth ? 'height' : 'width'
      // Model the CSS box only; drag clamping and generated styles above are the
      // production implementation. A content-box write adds the border again.
      measured = { ...measured, [key]: Math.round(parseFloat(inline[axis]) + (inline.boxSizing === 'border-box' ? 0 : borders[key])) }
      const layout = core.paneGeometry(chrome, box, panesRef.current, measured)
      return { size: measured[key], max: layout.limits[key].max, inline }
    },
  }
}

test('only overridden pane sizes include their borders, and reset removes that override', () => {
  for (const chrome of ['stack', 'compact', 'columns']) {
    const core = paneCore()
    const box = chrome === 'columns' ? { width: 1000, height: 600 } : { width: 380, height: 900 }
    const bucket = core.panBucket(chrome, box)
    for (const key of core.PANE_CHROME_KEYS[chrome]) {
      const fresh = core.paneGeometry(chrome, box, core.normalizePanes(null))
      assert.equal(paneStyleFor(fresh, chrome === 'columns', key), null, chrome + ':' + key + ' keeps its stylesheet default')
      const config = core.withPaneRatio(core.normalizePanes(null), bucket, key, 0.3)
      const layout = core.paneGeometry(chrome, box, config)
      const dimension = key === 'diff' || chrome !== 'columns' ? 'Height' : 'Width'
      const inline = paneStyleFor(layout, chrome === 'columns', key)
      assert.deepEqual(inline, {
        [dimension.toLowerCase()]: layout.overrides[key] + 'px',
        ['max' + dimension]: layout.overrides[key] + 'px',
        boxSizing: 'border-box',
      }, chrome + ':' + key + ' uses an outer-box size, including restored ratios')
      const reset = core.withPaneRatio(config, bucket, key, null)
      assert.equal(paneStyleFor(core.paneGeometry(chrome, box, reset), chrome === 'columns', key), null)
    }
  }
})

test('repeated over-limit pane drags stop and never creep during the return gesture', () => {
  const cases = [
    ...['stack', 'compact'].flatMap((chrome) => [true, false].map((treeOpen) => ({
      chrome, treeOpen, box: { width: 380, height: 700 }, key: 'changes', initial: { tree: 200, changes: 300 },
    }))),
    { chrome: 'stack', treeOpen: true, box: { width: 500, height: 700 }, key: 'tree', initial: { tree: 200, changes: 300 } },
    { chrome: 'compact', treeOpen: true, box: { width: 380, height: 700 }, key: 'tree', initial: { tree: 200, changes: 300 } },
    { chrome: 'columns', treeOpen: true, box: { width: 1000, height: 600 }, key: 'tree', initial: { tree: 200, changes: 290 } },
    { chrome: 'columns', treeOpen: true, box: { width: 1000, height: 600 }, key: 'changes', initial: { tree: 200, changes: 290 } },
    { chrome: 'columns', treeOpen: true, box: { width: 1000, height: 600 }, key: 'diff', initial: { tree: 200, changes: 290, diff: 200 } },
  ]
  for (const item of cases) {
    for (const border of [1, 2 / 3]) {
      const label = item.chrome + ':' + item.key + ' tree=' + item.treeOpen + ' border=' + border
      const harness = paneDragHarness(item.chrome, item.box, item.treeOpen, item.initial, { [item.key]: border })
      const initial = item.initial[item.key]
      assert.equal(harness.style(item.key), null, label + ' starts without an override')
      assert.equal(harness.move(item.key, initial + 8).size, initial + 8, label + ' follows an in-range drag 1:1')
      const stopped = harness.move(item.key, 1000)
      for (const raw of [1100, 1200, 1150, 1100, 1050, 1000]) {
        const next = harness.move(item.key, raw)
        assert.equal(next.size, stopped.size, label + ' stays still beyond the limit, including reverse mouse movement')
        assert.equal(next.max, stopped.max, label + ' keeps a stable upper limit')
      }
      assert.equal(harness.move(item.key, stopped.size - 8).size, stopped.size - 8, label + ' follows back inside the range')
      assert.equal(harness.reset(item.key), null, label + ' resets to stylesheet sizing')
    }
  }
})

test('border-box pane sizing preserves the cramped first-drag protection', () => {
  const harness = paneDragHarness('columns', { width: 674, height: 482 }, true,
    { tree: 201, changes: 291 }, { tree: 1 })
  assert.equal(harness.move('tree', 209).size, 209, 'the first drag grows from the measured size instead of shrinking')
  const stopped = harness.move('tree', 1000)
  assert.equal(674 - 16 - stopped.size - 291, paneCore().PANE_MAIN_FLOOR_PX)
  assert.equal(harness.move('tree', 1100).size, stopped.size, 'the relaxed ceiling stays stable too')
})

test('the pane dividers are draggable, touch-safe and keyboard reachable', () => {
  const gutter = cssRule('.board-gutter')
  assert.match(gutter, /touch-action:none/, 'a touch drag must resize the pane, not scroll the panel')
  assert.match(cssRule('.board-gutter-v'), /width:8px/, 'the hit area is wider than the hairline it paints')
  assert.match(cssRule('.board-gutter-h'), /height:8px/)
  assert.match(cssRule('.board-gutter::after'), /var\(--dsw-alias-border-l2\)/, 'the divider line uses border-l2 for clear section separation')
  assert.match(client, /setPointerCapture/, 'the drag must survive leaving the hit area')
  assert.match(client, /\.board-pane-dragging,\.board-pane-dragging \*\{user-select:none\}/, 'no text selection while dragging')
  assert.match(client, /onLostPointerCapture/, 'a dropped capture must still finish the gesture')
  // Double-click resets and the arrow keys nudge (Shift = 4x).
  assert.match(client, /onDoubleClick: \(\) => props\.onReset\(\)/)
  assert.match(client, /const step = event\.shiftKey === true \? 32 : 8/)
  assert.match(client, /role: 'separator'/)
})

test('a divider only exists when it can move something', () => {
  // v0.8.0 shipped the history↔diff divider as a dead control: it wrote storage
  // and moved its own aria while the diff pane never got the inline size (the
  // render ignored it). That part stays locked below. The second half used to
  // lock the OPPOSITE of today's behaviour: the columns chrome's key set had no
  // diff pane, so its diff window (fixed max-height:55%) could not be resized
  // at all — user report. Every chrome now hands out a real diff window; the
  // diff keeps measuring HEIGHT even where the chrome runs sideways.
  assert.match(client, /const diffPaneOf = \(fill\) => [^\n]*style: fill === true \? null : paneStyle\('diff'\)/,
    'the diff pane must actually consume the stored size')
  assert.match(client, /if \(limit === undefined \|\| limit\.max <= limit\.min\) return null/,
    'no pane in this chrome, or no travel in either direction, means no divider element')
  assert.match(client, /value: Math\.min\(Math\.max\(Math\.round\(paneLayout\.effective\[key\]/, 'aria-valuenow is clamped into the window it announces')
  const core = paneCore()
  assert.deepEqual(core.PANE_CHROME_KEYS.columns, ['tree', 'changes', 'diff'])
  assert.ok(core.PANE_LIMITS['columns:diff'] !== undefined, 'the columns chrome has a diff window to hand out')
  const columns = core.paneGeometry('columns', { width: 700, height: 400 }, core.normalizePanes(null), { diff: 150 })
  assert.ok(columns.limits.diff !== undefined && columns.limits.diff.max > columns.limits.diff.min,
    'the columns chrome hands out a real diff window')
  assert.deepEqual(core.PANE_CHROME_KEYS.stack, ['tree', 'changes'],
    'the stacked chrome puts history and diff in one tabbed window (v0.26.1)')
  const stacked = core.paneGeometry('stack', { width: 700, height: 800 }, core.normalizePanes(null), { diff: 150 })
  assert.equal(stacked.limits.diff, undefined, 'so it hands out no diff divider at all')

  // The columns diff divides the body HEIGHT, not the chrome's own width
  // dimension: 0.5 of a 400px-tall body lands at 200px even in a 1000px-wide
  // panel (and the history list keeps its 120px floor: ceiling 280).
  const wide = core.paneGeometry('columns', { width: 1000, height: 400 },
    core.normalizePanes({ panes: { 'columns:wide': { diff: 0.5 } } }), { diff: 150 })
  assert.equal(wide.overrides.diff, 200, 'a columns diff ratio converts against the body height')
})

test('the changes header keeps its count right after the title (v0.26.2)', () => {
  // User report: the number after "变更" floated in the middle of the header row.
  // `.board-count` pins itself to the right edge (that is right for the branch /
  // folder groups), so the changes head opts back out of that for its own badge.
  assert.match(client, /'\.board-count\{margin-left:auto;opacity:\.6;font-weight:400\}'/,
    'the shared badge still right-aligns in the group rows')
  assert.match(cssRule('.board-changes-head .board-count'), /margin-left:0/,
    'the changes header pulls its own count back beside the title')
  const tabsIdx = client.indexOf("const modeTabs = props.onChangesMode === undefined ? null : E('div', { className: 'board-seg board-cp-seg board-changes-tabs'")
  const headIdx = client.indexOf("const head = props.hideHeader === true ? null : E('div', { className: 'board-section-head board-changes-head' }")
  assert.ok(tabsIdx !== -1 && headIdx !== -1 && tabsIdx < headIdx, 'modeTabs is defined right above head')
  const slice = client.slice(tabsIdx, headIdx + 400)
  assert.match(slice, /fill\(t\('seg\.changes'\), \{ n: total \}\)/,
    'changes tab shows the changes total right beside the title')
  assert.match(slice, /fill\(t\('checkpoints\.tabCount'\), \{ n: checkpointsCount \}\)/,
    'checkpoints tab shows the checkpoints count right beside the title')
  assert.match(slice, /foldToggle,\s*\n\s*modeTabs,/,
    'header renders the fold toggle followed directly by the flat mode tabs without duplicating the title')
})

test('a rail switch writes exactly its own field, and a refused write rolls back', () => {
  // task-30. Three shapes are locked here because each one produced a switch
  // that lied about the Host's document:
  //  1. one field per write — a whole-config write derived from a stale render
  //     clobbers a sibling toggled a moment earlier (measured: 4 of 16 rapid
  //     toggles never reached the row Config);
  //  2. the user's intent is kept SYNCHRONOUSLY — two clicks inside one frame
  //     both read the pre-click snapshot, so the second click recomputed the
  //     same target and the toggle was lost (a fast double click netted one step);
  //  3. a refused/failed write puts the switch back and says so — never a switch
  //     that stays flipped while the Host still holds the old value.
  const core = client.slice(client.indexOf('/* ---- rail config core'), client.indexOf('/* ---- end rail config core'))
  const helpers = new Function('RAIL_IDS', core
    + '\nreturn { railFieldOf: railFieldOf }')(['refresh', 'tree', 'float', 'newBranch'])
  assert.equal(helpers.railFieldOf('newBranch'), 'railNewBranch')

  const writer = client.slice(client.indexOf('function writeRailFields('), client.indexOf('/* One-shot move of the pre-settings rail config'))
  assert.ok(writer.length > 300, 'writeRailFields must exist')
  assert.match(writer, /active\.mutate\(ops\)/, 'a burst is submitted as ONE atomic mutation')
  assert.match(writer, /if \(ready\.writable !== true \|\| typeof active\.mutate !== 'function'\) return \{ sent: false, reason: 'read-only' \}/,
    'a read-only document must refuse instead of pretending')
  assert.match(writer, /return \{ sent: false, reason: 'not-ready' \}/,
    'a config surface that has not answered yet must refuse instead of writing anywhere else')
  assert.doesNotMatch(writer, /railIdOfField|window\.localStorage/, 'the retired localStorage fallback must not come back')
  assert.match(client, /function writeRailField\(field, value, form\) \{\n\s+return writeRailFields\(\[\{ op: 'set', path: \[field\], value: value \}\], form\)/,
    'the single-field writer is a wrapper over the batched one')

  const card = client.slice(client.indexOf('function RailSettingsCard('), client.indexOf('function RailSettings('))
  assert.match(card, /const intent = useRef\(\{\}\)/, 'the intent map must live in a ref (synchronous, survives re-render)')
  assert.match(card, /Object\.prototype\.hasOwnProperty\.call\(intent\.current, field\)/,
    'both shown() and toggle() must read the synchronous intent before the snapshot')
  assert.match(card, /const FLUSH_MS = 250|FLUSH_MS/, 'the write window is a named constant')
  assert.match(card, /const dirty = useRef\(new Map\(\)\)/, 'the card collects touched fields WITH their target')
  assert.match(card, /dirty\.current\.set\(field, wanted\)/, 'the target is recorded per field')
  // The accepted document can already agree with the user's new value, which
  // clears the optimistic intent before the flush runs; a flush reading the
  // render-time intent would then submit the OPPOSITE of the click (measured: a
  // fast double click wrote the switch back to false).
  assert.match(card, /const targets = new Map\(dirty\.current\)/, 'the flush reads the recorded targets, not the render-time intent')
  assert.match(card, /value: targets\.get\(field\) === true/, 'the submitted value comes from the recorded target')
  assert.match(card, /scheduleFlush\(\)/, 'a toggle schedules a flush instead of writing immediately')
  assert.match(card, /const outcome = writeRailFields\(ops, scope\)/, 'the flush submits the whole burst at once')
  assert.match(card, /const rollbackFields = \(fields\) => \{/, 'a refused or failed batch has a rollback')
  assert.match(card, /delete intent\.current\[field\]/, 'the rollback clears the optimistic intent')
  assert.match(card, /if \(accepted !== true\) \{/, 'the settled promise decides whether to roll back')
  assert.match(card, /const reconcile = \(field, want, attempt\) => \{/, 'the card reconciles against the accepted document')
  assert.match(card, /if \(hostValue === want\) return/, 'a converged field needs no further work')
  assert.match(card, /if \(attempt === 0\) \{/, 'a lost write is re-issued exactly once')
  // The control's own answer is the TARGET; inverting it writes the opposite.
  assert.match(card, /const wanted = fromControl !== null/, 'the control value is the target when available')
  assert.match(card, /\? fromControl\n/, 'fromControl is used as-is, never inverted')
  assert.match(card, /typeof event\.target\.checked === 'boolean'/, 'the control is read through the event, with a fallback for the label span')
  assert.match(card, /reconcile\(field, targets\.get\(field\) === true, 0\)/, 'every accepted batch schedules the check against its target')
  assert.match(card, /for \(const timer of Array\.from\(timers\.current\)\) clearTimeout\(timer\)/, 'unmount clears pending checks')
  assert.match(card, /t\('settings\.rail\.writeFailed'\)/, 'a refused write is told to the user')
  assert.match(card, /t\('settings\.rail\.readonly'\)/, 'a read-only host is told to the user')
  assert.match(card, /disabled: readOnly === true/, 'read-only switches are disabled, not dead controls')

  // Both new sentences exist in every dictionary (the key-set test would also
  // catch a missing one, but a named guard says WHY it must stay).
  for (const key of ['settings.rail.writeFailed', 'settings.rail.readonly']) {
    const occurrences = client.split("'" + key + "'").length - 1
    assert.ok(occurrences >= 2, key + ' must ship in ZH + EN + every LOCALES entry (saw ' + occurrences + ')')
  }

  // The placement switch (issue #8) rides the same optimistic-write contract.
  assert.match(card, /'data-placement-row': field/, 'the placement row is addressable')
  assert.match(card, /const field = 'conversationTab'/, 'one row-Config field backs the switch')
  assert.match(card, /values\[field\] !== false/, 'an absent value means the default: shown')
  assert.match(host, /shape\.conversationTab = schema\.boolean\(\)\.default\(true\)\.volatile\(\)/,
    'the host schema declares the field with default true')
  // The immersive switch (issue #8 round 3): the SAME contract, and the SAME
  // trap — a client-side field the host schema does not declare is rejected by
  // the Host's volatility check ("Config field … is not volatile"), the mutate
  // fails without any console noise, and the switch silently rolls back. Both
  // halves must declare the field; both defaults must be true.
  assert.match(card, /const field = 'immersive'/, 'the immersive switch is backed by its own row-Config field')
  assert.match(host, /shape\.immersive = schema\.boolean\(\)\.default\(true\)\.volatile\(\)/,
    'the host schema declares the immersive field with default true')
  // The composer-status switch (v0.19.0) shipped WITHOUT its host field and the
  // Host refused every write: the card rolled the switch back and said "设置没写
  // 进去" (v0.19.7 user report). It is the same contract as the two above.
  assert.match(card, /const field = 'composerStatus'/, 'the composer pill switch is backed by its own row-Config field')
  assert.match(host, /shape\.composerStatus = schema\.boolean\(\)\.default\(true\)\.volatile\(\)/,
    'the host schema declares the composerStatus field with default true')
  assert.match(card, /const field = 'composerInitGit'/, 'the non-Git composer init switch is backed by its own row-Config field')
  assert.match(host, /shape\.composerInitGit = schema\.boolean\(\)\.default\(false\)\.volatile\(\)/,
    'the host schema declares the composerInitGit field with default false')
  // Issue #28 turned the boolean inline-diff switch into a three-way placement
  // row: the card now writes a STRING field, so it goes through selectRow and
  // the host declares a string schema — the two shapes differ, which is exactly
  // the v0.19.7 class of bug (write a field the Host schema does not carry).
  assert.match(card, /selectRow\(field, 'settings\.diff\.placement'/,
    'the diff placement row is a picker, not a switch')
  assert.match(card, /const field = 'diffPlacement'/,
    'the diff placement row is backed by its own row-Config field')
  assert.match(host, /shape\.diffPlacement = schema\.string\(\)\.default\('inline'\)\.volatile\(\)/,
    'the host schema declares the diffPlacement string field')
  // Generic guard, so the NEXT field cannot repeat the v0.19.7 bug: every
  // row-Config field the card writes must be declared volatile in the host
  // schema. Rail fields are covered by the RAIL_CONFIG_IDS parity test above.
  const writtenFields = new Set()
  for (const match of card.matchAll(/const field = '([A-Za-z]+)'/g)) writtenFields.add(match[1])
  for (const match of card.matchAll(/(?:textRow|selectRow)\('([A-Za-z]+)'/g)) writtenFields.add(match[1])
  assert.ok(writtenFields.size >= 5, 'the card should still write the placement and commit fields')
  for (const field of writtenFields) {
    assert.match(host, new RegExp('shape\\.' + field + ' = schema\\.'),
      'the host schema must declare the row-Config field the card writes: ' + field)
  }
  // The label click must INVERT what is on screen. The old spelling of the
  // fallback (`cond ? a : values[field] !== false) !== true`) parses as
  // `cond ? a : (values[field] !== false)` and then negates only the last
  // operand, so a label click recomputed the CURRENT value and wrote it back —
  // a silent no-op. One shared helper keeps the inversion on the whole value.
  assert.match(card, /const placementTarget = \(field, fromControl\) => \{/,
    'the placement target rule lives in one helper')
  assert.match(card, /return current !== true/, 'the fallback target is the inverse of what is on screen')
  // Check CODE, not the comment that quotes the old spelling.
  const cardCode = card.replace(/\/\*[\s\S]*?\*\//g, '')
  assert.doesNotMatch(cardCode, /values\[field\] !== false\) !== true/,
    'the precedence trap must not come back: parenthesize the whole fallback')
  for (const field of ['conversationTab', 'immersive', 'composerStatus', 'composerInitGit']) {
    assert.match(card, new RegExp("const field = '" + field + "'\\n\\s+const inputId = 'board-placement-' \\+ field\\n\\s+const shown = placementShown\\(field\\)"),
      field + ' must read its switch state through placementShown')
  }
  assert.match(card, /const wanted = placementTarget\(field, fromControl\)/,
    'every placement toggle derives its target from the shared helper')
  // The diff placement row replaced the fourth switch (issue #28): its label is
  // a <select>, so it carries no placementShown/placementTarget pair at all.
  assert.doesNotMatch(card.replace(/\/\*[\s\S]*?\*\//g, ''), /const field = 'inlineDiff'/,
    'the retired inline-diff switch must not come back beside the placement row')
  for (const key of ['settings.placement.title', 'settings.placement.tab', 'settings.placement.tabHint',
    'settings.placement.immersive', 'settings.placement.immersiveHint',
    'settings.diff.placement', 'settings.diff.placementHint']) {
    const occurrences = client.split("'" + key + "'").length - 1
    assert.ok(occurrences >= 2, key + ' must ship in ZH + EN + every LOCALES entry (saw ' + occurrences + ')')
  }
})

test('the settings card renders five grouped cards with native switches and segmented controls, never folded', () => {
  // DSH-native multi-section layout: five always-visible groups, each a title
  // plus a rounded card. Switches are real role=switch buttons and choice rows
  // render as a tablist SegmentedControl. Nothing folds, and the page never
  // early-returns for a loading/unavailable host document.
  const card = client.slice(client.indexOf('function RailSettingsCard('), client.indexOf('function RailSettings('))
  for (const key of ['settings.group.workspace', 'settings.group.display', 'settings.group.rail',
    'settings.group.aiCommit', 'settings.group.checkpoints']) {
    assert.match(card, new RegExp("'" + key.replace(/\./g, '\\.') + "'"),
      'the ' + key + ' group title comes from the dictionary')
  }
  assert.match(card, /className: 'board-settings-group'/, 'groups are sections of the settings page')
  assert.match(card, /className: 'board-settings-group-title'/, 'each group has a 13px/500 title')
  assert.match(card, /className: 'board-settings-card'/, 'each group body is a rounded card')
  assert.match(card, /className: 'board-settings-rail-grid'/, 'the rail group uses an adaptive grid')
  assert.match(card, /role: 'switch'/, 'switches are native role=switch buttons')
  assert.match(card, /className: 'board-switch'/, 'switches use the shared native switch class')
  assert.match(card, /role: 'tablist'/, 'choice rows render a SegmentedControl tablist')
  assert.match(card, /role: 'tab', 'aria-selected'/, 'segmented items announce the selected tab')
  assert.match(card, /'data-settings-status': status/, 'the root exposes the host-document status')
  assert.match(card, /const hostReady = status === 'ready' && values !== null/, 'hostReady gates only the host-backed controls')
  assert.match(card, /const hostDisabled = hostReady !== true \|\| writable !== true/, 'hostDisabled covers not-ready and read-only')
  assert.match(card, /className: 'board-settings-banner'/, 'not-ready and read-only states show a banner at the top')
  assert.doesNotMatch(card, /if \(status === 'loading'/, 'the whole settings page is never hidden while loading')
  assert.doesNotMatch(card, /const \[folds, setFolds\]/, 'collapsible sections are gone')
  assert.doesNotMatch(card, /board-foldHead/, 'no fold header renders inside the settings card')
  const titleOccurrences = client.split("'settings.rail.title'").length - 1
  assert.ok(titleOccurrences >= 3, 'settings.rail.title must ship in ZH + EN (saw ' + titleOccurrences + ')')
})

test('the ai commit message keeps the model honest and the input bounded', async () => {
  // Issue #6. Four shapes are locked here because each one has produced (or could
  // produce) a "false success" in this repository before:
  //  1. an adapter failure arrives as a terminal `finish`, NOT as a throw — so the
  //     collector must surface the finish and the caller must refuse to treat
  //     "no text" as "the model said nothing";
  //  2. the change set is bounded (per file, total, lock files, binaries) and the
  //     accounting is returned so the UI can say what the model did NOT see;
  //  3. the user's own instructions are DATA in the user message, never the system
  //     prompt, and they are capped;
  //  4. the reply is cleaned of the wrappers models habitually add.
  const commitHost = read('src/host/commit-message.js')
  const start = commitHost.indexOf('const COMMIT_MAX_PROMPT_CHARS')
  const end = commitHost.indexOf('export function setCommitServices')
  assert.ok(start >= 0 && end > start, 'the ai commit block must keep its bounds')
  const block = commitHost.slice(start, end)
  const api = new Function(block + '\nreturn { collectCommitStream, commitInputOf, commitMessagesOf, cleanupCommitMessage, COMMIT_MAX_PROMPT_CHARS, COMMIT_TOTAL_BYTES, COMMIT_FILE_BYTES, COMMIT_FILE_LINES, COMMIT_MAX_FILES }')()

  // 1 — the finish is reported, whichever way the adapter failed.
  const ok = await api.collectCommitStream((async function* generate() {
    yield { type: 'text-delta', index: 0, text: 'feat: x' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })())
  assert.equal(ok.text, 'feat: x')
  assert.equal(ok.finish.kind, 'stop')
  const failed = await api.collectCommitStream((async function* generate() {
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'NO_CREDENTIAL', message: 'no API key' } } }
  })())
  assert.equal(failed.text, '')
  assert.equal(failed.finish.kind, 'error', 'an adapter failure must reach the caller as a finish')
  assert.equal(failed.finish.failure.message, 'no API key')
  const silent = await api.collectCommitStream((async function* generate() { yield { type: 'text-delta', index: 0, text: 'half' } })())
  assert.equal(silent.finish, null, 'a stream without a finish must be distinguishable from a successful one')
  const thought = await api.collectCommitStream((async function* generate() {
    yield { type: 'reasoning-delta', index: 0, text: 'thinking about it' }
    yield { type: 'text-delta', index: 0, text: 'feat: x' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })())
  assert.equal(thought.sawReasoning, true, 'a reasoning delta is recorded for the max-tokens diagnosis (issue #7)')
  assert.equal(thought.text, 'feat: x', 'reasoning text never lands in the message')

  // 2 — the budget: per-file lines, total bytes, lock files and binaries.
  const long = 'diff --git a/big.txt b/big.txt\n' + Array.from({ length: api.COMMIT_FILE_LINES + 50 }, (_, i) => '+line ' + i).join('\n')
  const lock = 'diff --git a/pnpm-lock.yaml b/pnpm-lock.yaml\n+x'
  const binary = 'diff --git a/logo.png b/logo.png\n+binary'
  const bounded = api.commitInputOf(long, lock + '\n' + binary)
  assert.equal(bounded.files.length, 1, 'lock files and binaries are dropped')
  assert.equal(bounded.files[0].path, 'big.txt')
  assert.ok(bounded.files[0].body.split('\n').length <= api.COMMIT_FILE_LINES + 1, 'a file is capped by lines')
  assert.equal(bounded.dropped, 2)
  assert.equal(bounded.truncated, true)
  const many = Array.from({ length: api.COMMIT_MAX_FILES + 5 }, (_, i) => 'diff --git a/f' + i + '.txt b/f' + i + '.txt\n+x').join('\n')
  const capped = api.commitInputOf(many, '')
  assert.equal(capped.files.length, api.COMMIT_MAX_FILES, 'the file count is capped')
  assert.equal(capped.dropped, 5, 'what was left out is counted, so the UI can say so')
  /* A file the total budget drops was never sent, so it must not be reported as
     "truncated": truncated means the model saw a shortened version of it. */
  const wide = api.commitInputOf('diff --git a/a.txt b/a.txt\n+' + 'x'.repeat(api.COMMIT_FILE_BYTES * 2), '')
  assert.equal(wide.truncated, true, 'a file that IS sent is reported as truncated')
  const manyBig = Array.from({ length: Math.ceil(api.COMMIT_TOTAL_BYTES / api.COMMIT_FILE_BYTES) + 1 },
    (_, i) => 'diff --git a/f' + i + '.txt b/f' + i + '.txt\n+' + 'y'.repeat(api.COMMIT_FILE_BYTES * 2)).join('\n')
  const droppedAfterTrim = api.commitInputOf(manyBig, '')
  assert.equal(droppedAfterTrim.dropped, 1, 'the file past the total budget is dropped')
  assert.ok(droppedAfterTrim.bytes <= api.COMMIT_TOTAL_BYTES)
  assert.equal(droppedAfterTrim.truncated, true, 'the files that WERE sent were trimmed')
  assert.ok(capped.bytes <= api.COMMIT_TOTAL_BYTES)

  // 3 — the user's words steer style; they never replace the rules.
  const spoken = api.commitMessagesOf({ files: [{ path: 'a.txt', body: 'diff --git a/a.txt b/a.txt' }] }, 'Use Conventional Commits')
  assert.match(spoken.system, /commit messages/)
  assert.match(spoken.system, /ONLY/)
  assert.ok(!spoken.system.includes('Conventional Commits'), 'a user instruction must not land in the system prompt')
  assert.ok(spoken.user.includes('Use Conventional Commits'), 'the instruction is appended to the user message')
  assert.ok(spoken.user.indexOf('Use Conventional Commits') > spoken.user.indexOf('diff --git'), 'it comes after the change set')
  assert.equal(api.commitMessagesOf({ files: [] }, '   ').user.includes('Additional requirements'), false, 'a blank prompt adds nothing')

  // 4 — the wrapper a model likes to add is removed, the text itself is kept.
  assert.equal(api.cleanupCommitMessage('```\nfeat: x\n```'), 'feat: x')
  assert.equal(api.cleanupCommitMessage('"feat: y"'), 'feat: y')
  assert.equal(api.cleanupCommitMessage('feat: z\n\nbody'), 'feat: z\n\nbody')

  // 5 — the route refuses instead of reporting an empty success, and the model
  // call asks for what a commit message needs.
  assert.match(block, /if \(finish === null \|\| finish === undefined\)/, 'a stream with no finish is refused')
  assert.match(block, /finish\.kind === 'error'/, 'an error finish is a failure')
  assert.match(block, /finish\.kind !== 'stop'/, 'any non-stop finish is surfaced')
  assert.match(block, /'llm-no-finish'|llm-no-finish/, 'the no-finish failure has its own code')
  assert.match(block, /if \(commitBusy\) throw new PanelError\('busy'/, 'one generation at a time')
  assert.match(block, /commitServices === null/, 'a host without llm/sessions is refused, not hung')
  assert.match(block, /reasoningEffort/, 'the reasoning setting reaches GenerateOptions')
  assert.match(host, /ctx\.inject\(\['llm', 'sessions'\]/, 'llm is injected, never exported as a hard dependency')
  assert.doesNotMatch(host, /export const inject = \[[^\]]*'llm'/, 'a host without llm must still load the plugin')
  /* Issue #7: the hardcoded maxTokens 512 plus "an unset effort resolves to
     reasoning ON at high" died inside the reasoning phase on every model —
     with thinking enabled the output cap budgets reasoning AND message
     together, so 512 was spent before one word of the message existed. */
  assert.doesNotMatch(block, /maxTokens: [0-9]/, 'no hardcoded output cap: the selected model\'s own configured cap is used')
  assert.match(block, /quietOffEffortOf/, 'an unset effort asks for off instead of the adapter default')
  assert.match(block, /row\.id === 'off'/, 'the off id is read from the route\'s efforts table, never assumed')
  assert.match(block, /effectiveReasoning === '' \? null : effectiveReasoning/, 'the response reports the effort actually sent')
  assert.match(block, /sawReasoning === true/, 'a budget burned by reasoning is named as such')
  assert.match(block, /spent the whole output budget/, 'the max-tokens diagnosis says what to do about it')
  assert.match(host, /'commit-models': commitModels/, 'the settings card has a model catalog route')
  assert.match(host, /'commit-efforts': commitEfforts/, 'the settings card has a per-model efforts route')
  assert.match(client, /commit-models/, 'the client queries the host model catalog for the picker')
  assert.match(client, /commit-efforts/, 'the client queries the per-model efforts for the picker')
  assert.match(client, /'settings\.commit\.modelFollow'/, 'the picker has its follow-the-session option')
  assert.match(client, /'settings\.commit\.reasoningDefault'/, 'the picker has its no-reasoning default option')
  assert.match(host, /shape\.commitModel|commitModel/, 'the model setting lives in the row Config')
})

test('the legacy rail migration lands every field, or does not claim to have run', async () => {
  // DEF-2 (P1): the migration used to fire sixteen unawaited set() calls and
  // stamp the marker immediately, so an upgrading user silently lost rail
  // settings (measured: 15 of 16 fields, and once all of them) and the marker
  // stopped any retry. It now submits ONE atomic mutation and only stamps the
  // marker once the Host accepted it.
  const source = client.slice(client.indexOf('function migrateRailConfig('), client.indexOf('function subscribeRailConfig('))
  assert.ok(source.length > 300, 'migrateRailConfig must exist')
  const build = (storage, outcome, accepted) => {
    const calls = []
    const notify = []
    const window = {
      localStorage: {
        getItem: (key) => (Object.prototype.hasOwnProperty.call(storage, key) ? storage[key] : null),
        setItem: (key, value) => { storage[key] = value; notify.push(key) },
      },
    }
    const writeRailFields = (ops, form) => { calls.push({ ops: ops, form: form }); return outcome }
    const run = new Function('window', 'RAIL_KEY', 'RAIL_MIGRATED_KEY', 'RAIL_IDS', 'railFieldOf', 'railValuesOfConfig', 'normalizeRail', 'railFormReady', 'writeRailFields', 'console',
      'let railMigrating = false\n' + source + '\nreturn migrateRailConfig')(window, 'dsh-git-board.rail.v1', 'dsh-git-board.rail.v1.migrated',
      ['refresh', 'tag', 'push'],
      (id) => 'rail' + id.charAt(0).toUpperCase() + id.slice(1),
      (config) => ({ railRefresh: config.hidden.indexOf('refresh') < 0, railTag: config.hidden.indexOf('tag') < 0, railPush: config.hidden.indexOf('push') < 0 }),
      (raw) => ({ order: [], hidden: Array.isArray(raw.hidden) ? raw.hidden : [] }),
      () => ({ status: 'ready', value: accepted }),
      writeRailFields,
      { warn: () => {} })
    return { run: run, calls: calls, storage: storage, notify: notify, form: { name: 'form' } }
  }

  // 1 — every legacy field goes in ONE atomic mutation, and the marker follows the write.
  const ok = build({ 'dsh-git-board.rail.v1': JSON.stringify({ order: [], hidden: ['refresh', 'tag'] }) }, { sent: true, settled: Promise.resolve(true) }, { railRefresh: true, railTag: true, railPush: true })
  ok.run(ok.form)
  assert.equal(ok.calls.length, 1, 'the migration submits exactly one write')
  assert.deepEqual(ok.calls[0].ops, [
    { op: 'set', path: ['railRefresh'], value: false },
    { op: 'set', path: ['railTag'], value: false },
  ], 'only the fields that actually differ are submitted, one op each')
  assert.equal(ok.storage['dsh-git-board.rail.v1.migrated'], undefined, 'the marker must not be stamped before the Host answers')
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(ok.storage['dsh-git-board.rail.v1.migrated'], '1', 'the marker is stamped once the write was accepted')

  // 2 — a refused write leaves the migration unmarked, and the next load retries.
  const refused = build({ 'dsh-git-board.rail.v1': JSON.stringify({ order: [], hidden: ['push'] }) }, { sent: true, settled: Promise.resolve(false) }, {})
  refused.run(refused.form)
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(refused.storage['dsh-git-board.rail.v1.migrated'], undefined, 'a refused write must not be marked as migrated')
  refused.run(refused.form)
  assert.equal(refused.calls.length, 2, 'the next load retries the migration')
  const notReady = build({ 'dsh-git-board.rail.v1': JSON.stringify({ order: [], hidden: ['push'] }) }, { sent: false, reason: 'read-only' }, {})
  notReady.run(notReady.form)
  assert.equal(notReady.storage['dsh-git-board.rail.v1.migrated'], undefined, 'an unwritable document must not be marked as migrated')

  // 3 — once migrated, it never runs twice, and a config that already agrees is a no-op.
  const already = build({ 'dsh-git-board.rail.v1': JSON.stringify({ order: [], hidden: ['push'] }), 'dsh-git-board.rail.v1.migrated': '1' }, { sent: true, settled: Promise.resolve(true) }, {})
  already.run(already.form)
  assert.equal(already.calls.length, 0, 'a migrated profile is not migrated again')
  const same = build({ 'dsh-git-board.rail.v1': JSON.stringify({ order: [], hidden: [] }) }, { sent: true, settled: Promise.resolve(true) }, { railRefresh: true, railTag: true, railPush: true })
  same.run(same.form)
  assert.equal(same.calls.length, 0, 'a document that already matches is not rewritten')
  assert.equal(same.storage['dsh-git-board.rail.v1.migrated'], '1', 'and it still counts as migrated')
})

test('the overwrite-draft confirmation carries both button labels in every dictionary', () => {
  // DEF-1 (P2): the AI overwrite dialog shipped without okLabel/cancelLabel, so
  // both buttons rendered empty while the other seven dialogs had text.
  const start = client.indexOf('const aiConfirmDialog =')
  const end = client.indexOf('const composer = E(')
  assert.ok(start > 0 && end > start, 'the confirm dialog must stay where the smoke test can see it')
  const dialog = client.slice(start, end)
  assert.match(dialog, /okLabel: t\('confirm\.ok'\)/, 'the confirm button needs a label')
  assert.match(dialog, /cancelLabel: t\('confirm\.cancel'\)/, 'the cancel button needs a label')
  for (const key of ['confirm.ok', 'confirm.cancel']) {
    const occurrences = client.split("'" + key + "'").length - 1
    assert.ok(occurrences >= 2, key + ' must exist in ZH + EN dictionaries (saw ' + occurrences + ')')
  }
})

test('the branch menu names both ends of merge and rebase (issue #39)', () => {
  // The menu used to say only "Merge into current branch" / "Rebase current
  // branch onto this", leaving the reader to work out which branch moves.
  const menuStart = client.indexOf('const branchMenu = useCallback')
  const menuEnd = client.indexOf('const commitMenu = useCallback')
  assert.ok(menuStart > 0 && menuEnd > menuStart, 'the branch menu must stay where the smoke test can see it')
  const menu = client.slice(menuStart, menuEnd)
  assert.match(menu, /label: current === '' \? t\('action\.rebaseCurrentOnto'\) : fill\(t\('action\.rebaseBranchOnto'\), \{ current: current, branch: entry\.name \}\)/)
  assert.match(menu, /label: current === '' \? t\('action\.mergeIntoCurrent'\) : fill\(t\('action\.mergeBranchInto'\), \{ current: current, branch: entry\.name \}\)/)
  assert.match(menu, /pushToast\(\{ text: fill\(t\('toast\.rebaseStarted'\)/, 'a rebase started from the menu needs its toast')

  const dialogStart = client.indexOf('function MergeDialog')
  const dialogEnd = client.indexOf('/* A draggable divider')
  assert.ok(dialogStart > 0 && dialogEnd > dialogStart, 'the merge dialog must stay where the smoke test can see it')
  const dialog = client.slice(dialogStart, dialogEnd)
  assert.match(dialog, /const current = props\.current === undefined \|\| props\.current === null \? '' : props\.current/)
  assert.match(dialog, /fill\(t\('merge\.title'\), \{ branch: props\.branch \}\)/, 'the title stays short instead of repeating the button')
  assert.match(dialog, /current === '' \? t\('action\.mergeIntoCurrent'\) : fill\(t\('action\.mergeBranchInto'\)/, 'a detached HEAD keeps the generic button')
  assert.match(client, /branch: dialog\.branch, current: headBranch/, 'the dialog needs the current branch name')

  for (const key of ['action.mergeBranchInto', 'action.rebaseBranchOnto', 'toast.rebaseStarted']) {
    const occurrences = client.split("'" + key + "'").length - 1
    assert.ok(occurrences >= 2, key + ' must exist in ZH + EN + every LOCALES entry (saw ' + occurrences + ')')
  }
})

test('the settings entry draws a gear, not a sunburst', () => {
  // The rail's settings button used to render a centre dot with eight rays — a
  // brightness glyph users read as "sun" — under the name `settings`. The entry
  // now carries the official product gear (toothed contour + centre hole).
  const table = client.slice(client.indexOf('const ICONS = {'), client.indexOf('const NATIVE_ID'))
  const line = table.slice(table.indexOf('settings: ['), table.indexOf('settings: [') + 2400)
  const paths = [...line.slice(0, line.indexOf('],')).matchAll(/'([^']*)'/g)].map((match) => match[1])
  assert.equal(paths.length, 2, 'a gear is a toothed contour plus a centre hole')
  assert.ok(paths[0].length > 500, 'the contour must be the long toothed outline, not a small circle')
  assert.ok(paths[1].length > 60 && paths[1].length < 400, 'the hole is the short circle path')
  for (const ray of ['M8 1.8v1.5', 'M8 12.7v1.5', 'M1.8 8h1.5', 'M12.7 8h1.5']) {
    assert.ok(line.indexOf(ray) < 0, 'no sun ray survives in the gear: ' + ray)
  }
  assert.match(client, /E\(Icon, \{ name: 'settings', size: 18 \}\)/, 'the rail settings button still uses it')
})

test('the rail settings live in the row Config, and the order is persisted there too', () => {
  // One document, one home. dsh >= 0.2.2-rc.1 serves a plugin's row Config
  // through ctx.configForms; the settings card toggles visibility, the panel's
  // gear editor reorders, and both write the same document. The old
  // localStorage home is read once by the migration and never written again.
  const start = client.indexOf('/* ---- rail config core')
  const end = client.indexOf('/* ---- end rail config core')
  assert.ok(start >= 0 && end > start, 'the rail config core must keep its markers')
  const core = new Function('RAIL_IDS', client.slice(start, end)
    + '\nreturn { railFieldOf: railFieldOf, railOrderOf: railOrderOf, railOrderText: railOrderText, railConfigOfValues: railConfigOfValues, railValuesOfConfig: railValuesOfConfig }')(['refresh', 'tree', 'float'])
  assert.equal(core.railFieldOf('newBranch'), 'railNewBranch')
  assert.equal(core.railFieldOf('float'), 'railFloat')
  assert.deepEqual(core.railConfigOfValues({ railRefresh: true, railTree: false, railOrder: 'float,refresh' }),
    { order: ['float', 'refresh', 'tree'], hidden: ['tree'] },
    'a stored permutation wins, unknown ids are dropped and missing ones are appended')
  assert.deepEqual(core.railConfigOfValues(null).hidden, [], 'a missing field means the default, which is shown')
  assert.equal(core.railOrderText(['tree', 'refresh', 'float']), 'tree,refresh,float')
  assert.equal(core.railOrderText(['refresh', 'tree', 'float']), '', 'the code order is the schema default, stored as empty')
  assert.equal(core.railOrderText(['nope', 'float', 'float', 'tree']), 'float,tree,refresh', 'duplicates and unknown ids are removed')
  assert.deepEqual(core.railValuesOfConfig({ hidden: ['float'], order: ['float', 'refresh', 'tree'] }),
    { railRefresh: true, railTree: true, railFloat: false, railOrder: 'float,refresh,tree' })

  // The host schema mirrors the client rail ids — a new action must not be
  // silently missing from the settings surface.
  const hostIds = host.slice(host.indexOf('const RAIL_CONFIG_IDS = ['), host.indexOf(']', host.indexOf('const RAIL_CONFIG_IDS = [')))
  const schemaIds = [...hostIds.matchAll(/'([a-zA-Z]+)'/g)].map((match) => match[1])
  const specIds = [...client.slice(client.indexOf('const RAIL_SPECS = ['), client.indexOf('const RAIL_IDS =')).matchAll(/\{ id: '([^']+)'/g)].map((match) => match[1])
  assert.ok(specIds.length >= 12, 'RAIL_SPECS should still be the action authority')
  assert.deepEqual(schemaIds, specIds, 'the host row Config must mirror RAIL_SPECS exactly (and in order)')
  assert.match(host, /shape\['rail' \+ id\.charAt\(0\)\.toUpperCase\(\) \+ id\.slice\(1\)\] = schema\.boolean\(\)\.default\(true\)\.volatile\(\)/,
    'every action is a volatile boolean defaulting to shown')
  assert.match(host, /export const Config = Schema === null \? undefined : railConfigSchema\(Schema\)/,
    'an unresolvable schema module must only disable the surface, never the row')

  // The host schema must declare EVERY field the client's settings card writes,
  // each one volatile (the Host refuses a write to a path that is not
  // volatile: `Config field "x" is not volatile`). v0.19.0-v0.19.6 wrote
  // `composerStatus` with no declaration at all, so the Host refused the write,
  // the card rolled the switch back and showed "设置没写进去" (v0.19.7 user
  // report). This list is the write surface; adding a card field without the
  // matching host line must turn this test red.
  const cardSource = client.slice(client.indexOf('function RailSettingsCard('), client.indexOf('function RailSettings('))
  const cardFields = new Set()
  for (const match of cardSource.matchAll(/const field = '([A-Za-z]+)'/g)) cardFields.add(match[1])
  for (const match of cardSource.matchAll(/(?:textRow|selectRow)\('([A-Za-z]+)'/g)) cardFields.add(match[1])
  for (const field of cardFields) {
    assert.match(host, new RegExp('shape\\.' + field + ' = schema\\.(?:boolean|string)\\(\\)'),
      'the host row Config must declare the field the settings card writes: ' + field)
  }
  assert.ok(cardFields.has('composerStatus'), 'the composer pill switch is part of the write surface')

  // Invariant 2, amended: the host half imports only node: builtins and its own
  // relative modules; the single outside module it may REACH (lazily, guarded)
  // is the host-provided schema module every sibling plugin uses for row Config.
  const dynamicImports = [...host.matchAll(/await import\('([^']+)'\)/g)].map((match) => match[1])
  assert.deepEqual(dynamicImports, ['@deepseek-ai/schemastery'], 'the only allowed non-node reach, and it must stay dynamic')
  assert.doesNotMatch(host, /from '(?!node:|\.\.?\/)/, 'host half may only import node: builtins or its own relative modules')

  // Client wiring: the detail-page seat, the rc.1 configForms service, one-shot
  // migration, and a gear that always opens the editor with the reorder controls.
  assert.match(client, /const SETTINGS_BUNDLE = 'dsh-git-board'/)
  assert.match(client, /const RAIL_NS = 'git-board'/)
  assert.match(client, /slots\.inject\('plugins\.bundle\.config'/)
  assert.match(client, /\{ name: 'plugins\.bundle\.config', key: SETTINGS_BUNDLE, locale: LOCALE_NS \}/)
  assert.doesNotMatch(client, /settings\.plugin\.item/, 'the legacy settings-list seat must stay gone')
  assert.match(client, /ctx\.inject\(\['configForms'\]/)
  assert.match(client, /const RAIL_MIGRATED_KEY = 'dsh-git-board\.rail\.v1\.migrated'/)
  assert.match(client, /const scope = railForm/, 'the card reads the module configForms handle directly')
  assert.match(client, /onClick: \(\) => setRailSettings\(true\)/, 'the gear always opens the in-panel editor')
  assert.doesNotMatch(client, /railSettingsTarget|navigation\.openBundle|props\.openSettings/,
    'rc.1 has no plugin-settings navigation path from the rail')
})

test('every overlay is clamped to the panel it lives in', () => {
  // Found while making the panel draggable (issue #5): the dock can now be dragged
  // narrower than the overlays' own minimum, and a fixed min-width BEATS max-width
  // in CSS — so the context menu came out wider than the panel and hung past its
  // right edge. Invariant 13 is about the panel's box, not just its origin.
  assert.match(cssRule('.board-menu'), /box-sizing:border-box/)
  assert.match(cssRule('.board-menu'), /min-width:200px/, 'the menu keeps a readable floor; the panel cap lives on .board-menu-wrap')
  assert.match(cssRule('.board-menu-wrap'), /max-width:calc\(100% - 8px\)/, 'the panel cap moved to the wrapper')
  assert.match(cssRule('.board-dialog'), /box-sizing:border-box/, 'a content-box dialog adds its padding on top of the clamp')
  assert.match(cssRule('.board-dialog'), /min-width:min\(240px,100%\)/)
  assert.match(cssRule('.board-dialog'), /max-width:min\(420px,94%\)/)
  assert.match(cssRule('.board-dialog-wide'), /min-width:min\(360px,92%\)/)
  assert.match(cssRule('.board-toasts'), /max-width:min\(340px,92%\)/)
  // Under the compact threshold the panel marks itself, and the nowrap labels that
  // would otherwise be clipped start wrapping inside the clamped box.
  assert.match(client, /compact \? ' board-root-narrow' : ''/)
  assert.match(client, /\.board-root-narrow \.board-menu-item\{white-space:normal\}/)
  assert.match(client, /\.board-root-narrow \.board-toast-text\{white-space:normal\}/)
})

test('every pane name a divider announces exists in every dictionary', () => {  const mapped = client.match(/const PANE_NAME_KEYS = \{([^}]*)\}/)
  assert.ok(mapped !== null, 'the pane name map must stay greppable')
  const keys = [...mapped[1].matchAll(/'([^']+)'/g)].map((match) => match[1])
  assert.deepEqual(keys, ['toolbar.tree', 'changes.title', 'pane.diff'])
  const zh = client.slice(client.indexOf('const ZH = {'), client.indexOf('const EN = {'))
  const en = client.slice(client.indexOf('const EN = {'), client.indexOf('const LOCALES = {'))
  for (const key of keys) {
    assert.ok(zh.includes("'" + key + "':"), 'ZH is missing ' + key)
    assert.ok(en.includes("'" + key + "':"), 'EN is missing ' + key)
  }
  // The template that wraps the name is looked up through t(), so the shared
  // dictionary test already covers all 21 languages for it.
  assert.match(client, /fill\(props\.t\('pane\.resize'\), \{ name: props\.t\(props\.nameKey\) \}\)/)
})

test('the conversation seat bails out of the shell keystroke cascade (v0.13.1 perf)', () => {
  // The conversation shell re-renders on EVERY composer keystroke, and the
  // view area re-renders with it. v0.13.0 dragged the whole Git panel tree
  // through a synchronous render per keypress while the Git view was active
  // (typing lag). The seat component must be memoized, and the comparator may
  // only honour the props it actually consumes — sessionId plus the two stable
  // bindings; the shell's per-render props (inspectCall, viewRequest, …) are
  // deliberately ignored so they can never re-open the cascade.
  assert.match(client, /const ConversationPanel = memo\(function ConversationPanel\(props\)/,
    'the conversation seat is wrapped in React.memo')
  assert.match(client, /\}, \(prev, next\) => prev\.sessionId === next\.sessionId && prev\.t === next\.t && prev\.ctx === next\.ctx\)/,
    'the comparator bails on identical session + bindings')
})

test('the first-paint cache seeds session switches inside one workspace (v0.13.1 perf)', () => {
  // Session-scoped seats remount per session switch; without a cache the whole
  // discovery + first-page chain re-ran and the chrome re-grew piece by piece.
  // The cache block is pure, so drive it directly: a fresh write reads back,
  // an expired entry reads as a miss, and eviction keeps the maps bounded.
  const core = client.slice(
    client.indexOf('/* ============================== first-paint cache'),
    client.indexOf('/* ============================== storage'))
  assert.ok(core.length > 300, 'the first-paint cache block must exist')
  /* The block carries its own PAINT_TTL_MS const, so only Date is injected
     (a frozen clock: every entry below reads as fresh, and the expiry branch
     is proven by the block's own Date.now() arithmetic instead). */
  const helpers = new Function('Date', core
    + '\nreturn { readPaintRepos, writePaintRepos, readPaintPage, writePaintPage, rememberPaintRoot, readPaintRoot }')(
    { now: () => 1_000 })
  helpers.writePaintRepos('/w', { repos: [], isRepo: true, cwd: '/w' })
  assert.deepEqual(helpers.readPaintRepos('/w'), { repos: [], isRepo: true, cwd: '/w' }, 'a fresh repos entry reads back')
  helpers.writePaintPage('/r', { summary: { head: 'x' }, branches: [], commits: [1], hasMore: false })
  assert.equal(helpers.readPaintPage('/r').summary.head, 'x', 'a fresh page entry reads back')
  assert.equal(helpers.readPaintPage('/missing'), undefined, 'an unknown root is a miss')
  helpers.rememberPaintRoot('/w', '/r')
  assert.equal(helpers.readPaintRoot('/w'), '/r', 'the last looked-at root survives the switch')
  // The seeding effect only fills COLD state (null summary / empty commits) and
  // never rolls live state back to the stale snapshot.
  const panel = client.slice(client.indexOf('const cachedPage = readPaintPage(repoRoot)'), client.indexOf('void refresh()'))
  assert.match(panel, /if \(summary === null && cachedPage\.summary !== undefined\) setSummary\(/, 'summary only seeds when cold and present')
  assert.match(panel, /if \(branches === null && cachedPage\.branches !== undefined\) \{/, 'branches only seed when cold and present')
  assert.match(panel, /if \(commits\.length === 0 && Array\.isArray\(cachedPage\.commits\)\) \{\s*setCommits\(/, 'commits only seed when cold and present')
  // A seeded page counts as an answer (issue #33): the history pane must not
  // claim "reading" for a list it just restored from the cache.
  assert.match(panel, /setCommitsLoaded\(true\)/, 'a seeded commit list is already loaded')
  // The write side records exactly the FIRST page, from refresh() itself — a
  // paged fetch (skip > 0) must never poison the seed with a concatenated list.
  const refreshFn = client.slice(client.indexOf('const refresh = useCallback'), client.indexOf('], [guard, loadSummary, loadBranches, loadCommits, repoRoot])'))
  assert.match(refreshFn, /loadCommits\(0\)/, 'the cache write rides the first-page refresh')
  assert.match(refreshFn, /writePaintPage\(repoRoot,/, 'refresh writes the cache')
})

test('overlapping loads keep the busy badge on and do not re-run the mount refresh', () => {
  /* The badge is driven by a depth ref now: concurrent guards (a second
     refresh landing on top of the first) must not clear it when the first one
     settles, or the top bar blinks 处理中. */
  const guardBlock = client.slice(client.indexOf('const guard = useCallback'), client.indexOf('/* ---- load trace'))
  assert.match(guardBlock, /busyDepthRef\.current \+= 1/, 'guard counts its entries')
  assert.match(guardBlock, /if \(busyDepthRef\.current === 0\) setBusy\(false\)/, 'only the last guard clears the badge')
  assert.doesNotMatch(guardBlock, /\n\s*setBusy\(false\)\n\s*\}\n\s*\}, \[\]\)/, 'no unconditional clear in finally')
  /* remoteReady is a ref inside refresh: when the first branch load made it a
     dependency, refresh got a new identity and the mount effect started a
     second full load immediately. */
  const refreshBlock = client.slice(client.indexOf('const refresh = useCallback'), client.indexOf('const browseBranch'))
  assert.match(refreshBlock, /remoteReadyRef\.current === true/, 'manual refresh tests the current remote ref')
  assert.match(refreshBlock, /\}, \[guard, loadSummary, loadBranches, loadCommits, repoRoot, base, browseRev, beginTrace, tracePhase, endTrace\]\)/, 'remoteReady is not a refresh dependency')
  assert.doesNotMatch(refreshBlock, /remoteReady[^R]/, 'refresh never closes over the remoteReady state')
  /* The shared-store watcher compares through a ref instead of calling
     pickRepo inside a state updater (that re-entered the watcher on render). */
  const watcherBlock = client.slice(client.indexOf('const onRepo = (sid, root)'), client.indexOf('const onBranch = (sid'))
  assert.match(watcherBlock, /repoRootRef\.current === root/, 'the watcher compares against the live pick')
  assert.doesNotMatch(watcherBlock, /setRepoRoot\(/, 'no side effect inside a state updater')
  assert.match(client, /if \(busy === true && RAIL_VIEW_IDS\.indexOf\(spec\.id\) < 0\) entry\.disabled = true/, 'busy disables refresh too')
})

test('issue #35: a failed commit keeps the draft; Discard All includes staged paths', async () => {
  const submitStart = client.indexOf('const submit = async (push) => {')
  const submitEnd = client.indexOf('const stageLabel =', submitStart)
  assert.ok(submitStart !== -1 && submitEnd > submitStart, 'ChangesPanel submit block found')
  const submitBlock = client.slice(submitStart, submitEnd)
  const makeSubmit = (onCommit) => {
    let message = 'fix: keep me'
    let amend = true
    const setMessage = (next) => { message = typeof next === 'function' ? next(message) : next }
    const setAmend = (next) => { amend = typeof next === 'function' ? next(amend) : next }
    const submit = new Function('props', 'message', 'amend', 'setMessage', 'setAmend',
      submitBlock + '\nreturn submit')({ busy: false, onCommit }, message, amend, setMessage, setAmend)
    return { submit, setMessage, get message() { return message }, get amend() { return amend } }
  }
  const ok = makeSubmit(async () => ({ output: 'done' }))
  assert.equal(await ok.submit(false), true)
  assert.equal(ok.message, '', 'a successful commit clears the draft')
  assert.equal(ok.amend, false, 'a successful commit clears amend')
  const failed = makeSubmit(async () => undefined)
  assert.equal(await failed.submit(false), false)
  assert.equal(failed.message, 'fix: keep me', 'a failed commit keeps the draft')
  assert.equal(failed.amend, true, 'a failed commit keeps amend')
  let release
  const inFlight = makeSubmit(() => new Promise((resolve) => { release = resolve }))
  const pending = inFlight.submit(false)
  // Simulate the user typing while the commit is in flight.
  inFlight.setMessage('typed while committing')
  release({ output: 'done' })
  await pending
  assert.equal(inFlight.message, 'typed while committing', 'text typed while committing is never clobbered')

  const discardStart = client.indexOf('const discardAllChanges = useCallback')
  const discardEnd = client.indexOf('/* SCM ▸ Commit', discardStart)
  assert.ok(discardStart !== -1 && discardEnd > discardStart, 'discardAllChanges block found')
  const calls = []
  const run = async (method, payload) => { calls.push({ method, payload }); return { undo: { id: 'u' } } }
  const summary = { changes: { staged: [{ path: 'a' }], unstaged: [{ path: 'a' }, { path: 'b' }], untracked: [{ path: 'u' }], conflicted: [{ path: 'c' }] } }
  const discardAll = new Function('useCallback', 'summary', 'run',
    client.slice(discardStart, discardEnd) + '\nreturn discardAllChanges')((fn) => fn, summary, run)
  await discardAll()
  assert.deepEqual(calls, [
    { method: 'discard', payload: { paths: ['a', 'b'], confirm: true } },
    { method: 'discard', payload: { paths: ['u'], untracked: true, confirm: true } },
  ], 'staged and unstaged tracked paths are deduped; untracked is a separate discard; conflicts are skipped')
  assert.match(client, /confirm\.discardMany/)
  assert.match(client, /discardablePaths/)
})

test('block separators paint on border-l2, not the hairline token (v0.13.1 style)', () => {
  // The pane/block separators used the faintest token; users could not see the
  // block structure. These eleven are the BLOCK borders; dialog innards and
  // menu separators deliberately keep the hairline.
  for (const selector of ['.board-topbar', '.board-rail', '.board-rail-row', '.board-pane-tree', '.board-pane-tree-stack',
    '.board-pane-changes', '.board-pane-changes-stack', '.board-compact-tree', '.board-filters', '.board-commit-box', '.board-diff-pane']) {
    const rule = cssRule(selector)
    assert.match(rule, /var\(--dsw-alias-border-l2\)/, selector + ' must draw its block border on border-l2')
  }
  for (const selector of ['.board-settings-list', '.board-menu-sep']) {
    const rule = cssRule(selector)
    assert.doesNotMatch(rule, /border-l2/, selector + ' stays on the hairline (not a block)')
  }
})

test('the AI commit message carries the picked repository (multi-repo workspace)', () => {
  // A workspace may hold several sibling repositories, so the session cwd need
  // not be one. Every other request carries `base` ({ cwd, repoRoot }); the AI
  // message built its payload from `cwd` alone, and the host — which resolves the
  // root from `cwd` whenever `repoRoot` is missing — answered not-a-repo.
  const aiRun = client.slice(client.indexOf('const aiRun = async () =>'), client.indexOf('setAiUndo('))
  assert.ok(aiRun.length > 200, 'the AI run block must exist')
  assert.match(aiRun, /request\('commit-message', Object\.assign\(/, 'one payload builder, like every other call')
  assert.match(aiRun, /props\.base/, 'the picked repository (base) is part of that payload')
  // A prop that is never handed down reads as undefined, so the component that
  // sends the request must actually receive the repo identity.
  const pane = client.slice(client.indexOf('E(ChangesPanel, {'), client.indexOf('onCommit:'))
  assert.match(pane, /base: base,/, 'Panel hands the repo identity down to ChangesPanel')
})

test('split + wrap rows share one source, and the preview carries a render boundary (issue #16)', () => {
  // The wrapped branch iterated hunkRows (per line: N dels + M adds + context)
  // but indexed into splitRows' output (paired runs: max(dels, adds) per run).
  // Any hunk where a del/add pair compresses - e.g. one deletion followed by
  // one addition - left paired[at] undefined past the run, SplitLine read
  // row.left on it, and the throw unmounted the whole preview tab (nothing
  // above the panel catches). v0.19.8: the wrapped branch iterates the SAME
  // list it indexes, chosen by split; and a class-based RenderBoundary keeps
  // a future throw to one explanatory line instead of a blank pane.
  assert.ok(client.includes('split === true && wrap !== true'), 'the split/wrap branch must exist')
  assert.match(client, /const rows = split === true \? paired : hunkRows\(hunk\)/,
    'the wrapped branch derives its row list from the same switch it renders with')
  const tail = client.slice(client.indexOf('const rows = split === true ? paired : hunkRows(hunk)'), client.indexOf('E(UnifiedLine, { key: at, row: row'))
  assert.ok(tail.length > 0, 'the derived-rows block must sit before the unified row render')
  assert.match(tail, /rows\.map\(\(row, at\) => split === true/, 'the mapped list is the derived one')
  assert.doesNotMatch(tail, /paired\[at\]/, 'paired is never indexed by a foreign index again')

  // The pairing claim behind the fix, proven on the real functions: one del +
  // one add compresses to a single split row while hunkRows keeps two lines.
  // Each function is lifted on its own (module-level, four-space indent) so
  // the slice cannot drag in neighbours that need host-side globals.
  const liftFn = (name) => {
    const start = client.indexOf('function ' + name + '(hunk)')
    assert.ok(start >= 0, name + ' must exist at module level')
    const end = client.indexOf('\n    function ', start + 10)
    assert.ok(end > start, name + ' must be followed by a sibling function')
    return client.slice(start, end)
  }
  const rowsFns = liftFn('hunkRows') + '\n' + liftFn('splitRows')
  const built = new Function(rowsFns + '; return { hunkRows, splitRows }')()
  const perLine = built.hunkRows({ oldStart: 1, newStart: 1, lines: ['-a', '+b'] })
  const paired = built.splitRows({ oldStart: 1, newStart: 1, lines: ['-a', '+b'] })
  assert.equal(perLine.length, 2, 'per-line counting keeps both rows')
  assert.equal(paired.length, 1, 'pairing compresses the run - the old index-overflow trigger')
  assert.ok('left' in paired[0] && 'right' in paired[0], 'each paired row already carries { left, right } for SplitLine')

  // The boundary: module-level class, silent diagnostics, one-line fallback,
  // wrapped around exactly the preview body that renders LineDiff.
  assert.match(client, /class RenderBoundary extends React\.Component/, 'the boundary is a real error boundary (classes only)')
  const boundary = client.slice(client.indexOf('class RenderBoundary extends React.Component'), client.indexOf('function LineDiff(props)'))
  assert.match(boundary, /getDerivedStateFromError/, 'it flips to the fallback on a child throw')
  assert.match(boundary, /componentDidCatch\(error\) \{\s*try \{ console\.error/, 'diagnostics are logged and can never rethrow')
  assert.match(client, /E\(RenderBoundary, \{ message: t\('preview\.boundary'\) \}, E\(LineDiff, \{/,
    'the preview body renders LineDiff inside the boundary with a localized fallback')
  assert.match(cssRule('.board-preview-boundary'), /var\(--dsw-alias-label-secondary\)/, 'the fallback line stays quiet, not alarm-red')
})

test('the remote branch tree folds by path like the local one (v0.19.9)', () => {
  // The strip is module-level and pure: a single remote name strips its
  // "<remote>/" prefix so the tree groups feature/…, fix/… directly; mixed
  // remotes, a bare name beside prefixed ones, or an empty list keep full
  // names (grouping under one folder named after the remote is noise).
  const start = client.indexOf('function remoteTreeStripOf(')
  assert.ok(start >= 0, 'remoteTreeStripOf must exist at module level')
  const end = client.indexOf('\n    function ', start + 10)
  assert.ok(end > start, 'remoteTreeStripOf must be followed by a sibling function')
  const strip = new Function(client.slice(start, end) + '; return remoteTreeStripOf')()
  // Always keep the "<remote>/" prefix so single-remote repos still show the
  // remote folder (e.g. "origin > main") instead of a bare "main" that looks
  // identical to local branches.
  assert.equal(strip(['origin/feature/a', 'origin/feature/b', 'origin/main', 'origin/fix/c']), '', 'single remote keeps its remote folder prefix')
  assert.equal(strip(['origin/a', 'upstream/b']), '', 'mixed remotes keep full names')
  assert.equal(strip(['origin/main', 'main']), '', 'a bare name beside prefixed ones keeps full names')
  assert.equal(strip([]), '')
  assert.match(client, /kind === 'remote' \? 'cloud'/, 'remote branches render with the cloud icon')
  // Wiring: the remote section joins the grouped renderer under its own fold
  // namespace (its folder state stays independent of the local one), and the
  // visible-leaves mirror walks the SAME tree so Shift-ranges and Ctrl+A
  // follow the rendered order exactly.
  assert.match(client, /section\('remote', t\('branches\.remote'\), remotes, \(entry\) => Object\.assign\(\{\}, entry, \{ remote: true \}\), true, 'remote', remoteNameOf\)/,
    'the remote section renders through the grouped tree under the remote namespace')
  assert.match(client, /flatLeaves\(forestOf\(remotes\.map\(\(entry\) => Object\.assign\(\{\}, entry, \{ remote: true \}\)\), remoteNameOf\), 'remote', 0, visibleLeaves\)/,
    'the selection mirror walks the same namespaced tree')
  assert.match(client, /const forestOf = \(entries, nameOf\) =>/, 'forestOf accepts a name override')
  assert.match(client, /rowsOf\(forestOf\(entries\.map\(\(entry\) => decorate\(entry\)\), nameOf\), ns \|\| '', 0\)/,
    'the grouped renderer threads ns and nameOf through')
  // The remote HEAD symbolic ref arrives from git as a BARE "<remote>" name
  // (%(refname:short) of refs/remotes/<remote>/HEAD collapses that way); the
  // host drops it before it ever becomes a row — otherwise it pollutes the
  // tree AND defeats the single-remote prefix strip above.
  assert.match(host, /\/\^refs\\\/remotes\\\/\[\^\/\]\+\\\/HEAD\$\/\.test\(parts\[0\]\) === false\) remote\.push\(entry\)/,
    'the host filters <remote>/HEAD before listing remote branches')
})

describe('change-list structure, rendering and selection', () => {
  function declaration(name) {
    const start = client.indexOf('    function ' + name + '(')
    const end = client.indexOf('\n    }\n', start)
    assert.ok(start >= 0 && end > start, 'missing function: ' + name)
    return client.slice(start, end + 6)
  }
  const names = ['baseName', 'dirName', 'buildDirForest', 'projectChangeFiles', 'sortChangeFiles', 'buildChangeStructure', 'expandChangeRows', 'changeRowOffsets', 'windowStart', 'sameSelectionSet', 'selectionSetOf', 'marqueeKeysAtOffsets']
  const constants = ['EMPTY_SELECTION', 'EMPTY_CHANGE_FILES', 'EMPTY_FOLDED_DIRS', 'CHANGE_GROUP_KEYS', 'ITEM_HEIGHTS', 'WINDOW_OVERSCAN']
  const core = constants.map((name) => client.split('\n').find((line) => line.startsWith('    const ' + name + ' = '))).join('\n') + '\n' + names.map(declaration).join('\n')
  const helpers = new Function(core + '\nreturn { ' + names.join(',') + ', ITEM_HEIGHTS }')()
  const { projectChangeFiles, buildChangeStructure, expandChangeRows, changeRowOffsets, selectionSetOf, marqueeKeysAtOffsets, ITEM_HEIGHTS } = helpers
  const file = (path) => ({ path, index: ' ', worktree: 'M', additions: 0, deletions: 0 })
  const changes = (unstaged = []) => ({ conflicted: [], staged: [], unstaged, untracked: [], ignored: [] })

  function hooks() {
    const slots = []
    let cursor = 0
    let effects = []
    const useRef = (current) => { const at = cursor++; return slots[at] ??= { current } }
    const useState = (initial) => {
      const at = cursor++
      slots[at] ??= { value: typeof initial === 'function' ? initial() : initial }
      return [slots[at].value, (next) => { slots[at].value = typeof next === 'function' ? next(slots[at].value) : next }]
    }
    const useMemo = (make, deps) => {
      const at = cursor++
      if (!slots[at] || deps.some((dep, i) => !Object.is(dep, slots[at].deps[i]))) slots[at] = { value: make(), deps }
      return slots[at].value
    }
    const useEffect = (make, deps) => {
      const at = cursor++
      if (!slots[at] || deps.some((dep, i) => !Object.is(dep, slots[at].deps[i]))) {
        slots[at] = { deps }
        effects.push(make)
      }
    }
    return {
      bindings: { useRef, useState, useMemo, useCallback: (fn, deps) => useMemo(() => fn, deps), useEffect },
      render(fn, props) { cursor = 0; const result = fn(props); const pending = effects; effects = []; pending.forEach((effect) => effect()); return result },
    }
  }

  function panelHarness() {
    const runtime = hooks()
    const counts = {}
    let viewport = { scrollTop: 0, viewH: 240 }
    let elements = []
    const E = (type, props, ...children) => { const element = { type, props: props || {}, children: children.flat(Infinity) }; elements.push(element); return element }
    const observed = ['sortChangeFiles', 'buildDirForest']
    const instrument = observed.map((name) => `${name} = observe('${name}', ${name});`).join('\n')
    const compiled = new Function('env', `
      const { E, observe, useViewportBox, useRubberBand, useRef, useState, useMemo, useCallback, useEffect } = env;
      const memo = (render, compare) => ({ render, compare });
      const Fragment = 'fragment', Icon = 'icon', ConfirmDialog = 'confirm', ModelRoutePicker = 'model', MarqueeBox = 'marquee';
      const readTreeState = () => ({}), writeTreeState = () => {};
      const fill = (text, values) => text.replace('{n}', String(values.n));
      const isToggleModifier = (event) => event.ctrlKey === true || event.metaKey === true;
      ${core}
      ${instrument}
      ${client.slice(client.indexOf('    const ChangeRow = memo('), client.indexOf('    function ChangesPanel('))}
      ${declaration('ChangesPanel')}
      return { ChangeRow, ChangesPanel };
    `)({
      ...runtime.bindings, E, useEffect() {}, useViewportBox: () => viewport,
      useRubberBand: () => ({ box: null, swallowRef: { current: false } }),
      observe: (name, fn) => (...args) => { counts[name] = (counts[name] || 0) + 1; return fn(...args) },
    })
    let props = { t: (key) => key, summary: { changes: changes() }, groupBy: 'flat', selection: new Set(), anchorRef: { current: null }, onSelectionChange() {}, onFoldedDirs() {}, onDiff() {}, onStage() {}, onUnstage() {}, onDiscard() {}, onChangeMenu() {} }
    return {
      counts, ChangeRow: compiled.ChangeRow,
      render(next = {}, box = viewport) { props = { ...props, ...next }; viewport = box; elements = []; runtime.render(compiled.ChangesPanel, props); return { elements, rows: elements.filter((entry) => entry.type === compiled.ChangeRow) } },
    }
  }

  test('the changes tree condenses single-dir chains at every level with relative labels (issue #18)', () => {
    // buildDirForest always had a compress() pass, but it only ever ran on the
    // TOP-level roots: the recursion below level one handed back raw
    // single-child chains, so a deep package path repeated its full prefix on
    // every row (the reporter's walk-manager-modules/.../controller stack).
    const item = (path) => ({ path: path })
    // JetBrains shape: chains of single-child, file-less directories merge into
    // one node (path = the whole chain); any branch point stays its own level.
    const forest = helpers.buildDirForest([
      item('walk-main/java/cn/com/pxwk/base/controller/Todo.java'),
      item('walk-main/java/cn/com/pxwk/base/domain/vo/A.java'),
      item('walk-main/java/cn/com/pxwk/base/domain/vo/B.java'),
      item('walk-main/java/cn/com/pxwk/base/enums/E.java'),
      item('walk-main/resources/mapper/base/M.xml'),
    ], 'untracked')
    assert.equal(forest.roots.length, 1, 'the top chain stops at the java/resources branch')
    assert.equal(forest.roots[0].path.join('/'), 'walk-main')
    const kids = forest.sortedChildren(forest.roots[0])
    assert.deepEqual(kids.map((n) => n.path.join('/')).sort(), ['walk-main/java/cn/com/pxwk/base', 'walk-main/resources/mapper/base'].sort(), 'chains below the branch condense into one node each')
    assert.equal(forest.countOf(kids.map((n) => n.path.join('/').endsWith('mapper/base') ? n : n) && kids[1] !== undefined ? kids[0] : kids[0]), 4, 'the count walks the condensed subtree (1+2+1)')
    const base = kids.map((n) => n.path.join('/')).indexOf('walk-main/java/cn/com/pxwk/base')
    const baseKids = forest.sortedChildren(kids[base])
    assert.deepEqual(baseKids.map((n) => n.path.join('/')).sort(), ['walk-main/java/cn/com/pxwk/base/controller', 'walk-main/java/cn/com/pxwk/base/domain/vo', 'walk-main/java/cn/com/pxwk/base/enums'].sort(), 'grandchildren compress their own chains (domain/vo merges)')
    // Fold-all walks exactly the nodes the renderer shows.
    const ids = []
    const walk = (nodes) => { for (const n of nodes) { ids.push('untracked|' + n.path.join('/')); walk(forest.sortedChildren(n)) } }
    walk(forest.roots)
    assert.deepEqual(forest.ids, ids, 'collect() enumerates the same compressed tree the renderer shows')
  })

  test('statistics update current files while structural changes invalidate their group', () => {
    const data = changes([file('src/a.js'), file('src/b.js')])
    const first = projectChangeFiles(null, data)
    const incoming = structuredClone(data)
    Object.assign(incoming.unstaged[0], { additions: 8, deletions: 2 })
    const stats = projectChangeFiles(first, incoming)
    assert.equal(stats.groups, first.groups)
    assert.equal(stats.files.get('unstaged:src/a.js'), incoming.unstaged[0])
    for (const edit of [(next) => { next.unstaged[0].path = 'moved.js' }, (next) => { next.unstaged[0].index = 'A' }, (next) => { next.unstaged[0].worktree = 'D' }, (next) => next.staged.push(next.unstaged.shift())]) {
      const next = structuredClone(data)
      edit(next)
      const projected = projectChangeFiles(first, next)
      assert.notEqual(projected.groups.unstaged, first.groups.unstaged)
      assert.equal(projected.groups.ignored, first.groups.ignored)
    }
  })

  test('selection and stats reuse sorting while rows, actions and folder contents stay current', () => {
    const h = panelHarness()
    let language = 'en'
    const t = (key) => language + ':' + key
    const data = changes([file('z/deep/a/b.js'), file('root.js'), file('z/other/c.js')])
    const first = h.render({ t, summary: { changes: data }, groupBy: 'dir' })
    assert.deepEqual(first.elements.filter((entry) => entry.props.className === 'board-folder-name').map((entry) => entry.children[0]), ['en:changes.rootDir', 'z', 'deep/a', 'other'])
    assert.deepEqual(first.elements.filter((entry) => entry.props.className === 'board-folder-head').map((entry) => entry.children.find((child) => child?.props?.className === 'board-count').children[0]), ['1', '2', '1', '1'])
    const initial = { ...h.counts }
    h.render({ selection: new Set(['unstaged:root.js']) })
    const incoming = structuredClone(data)
    incoming.unstaged[1].additions = 7
    language = 'zh'
    const staged = []
    const onStage = (entry) => { staged.push(entry.path) }
    const updated = h.render({ summary: { changes: incoming }, onStage })
    assert.deepEqual(h.counts, initial)
    assert.equal(updated.rows[0].props.item, incoming.unstaged[1])
    assert.equal(updated.rows[0].props.stageLabel, 'zh:action.stage')
    /* The parent's arrow changes identity every render; the row receives a
       stable wrapper so its memo survives, and the wrapper still calls the
       LATEST callback (the parent's stage closure). */
    assert.equal(updated.rows[0].props.onStage, first.rows[0].props.onStage, 'row callbacks stay stable across parent renders')
    updated.rows[0].props.onStage(incoming.unstaged[1])
    assert.deepEqual(staged, ['root.js'], 'the stable wrapper calls the current parent callback')
    const firstRow = first.rows[0].props
    assert.equal(h.ChangeRow.compare(firstRow, { ...firstRow, onStage }), false)
    assert.equal(h.ChangeRow.compare(firstRow, { ...firstRow, stageLabel: 'zh:action.stage' }), false)
    const folded = h.render({ foldedDirs: { 'unstaged|z': true } })
    assert.deepEqual(folded.rows.map((row) => row.props.item.path), ['root.js'])
    assert.deepEqual(h.counts, initial)
  })

  test('5000 files create a bounded number of rows and scrolling changes the visible files', () => {
    const h = panelHarness()
    const entries = Array.from({ length: 5000 }, (_, i) => file('src/' + i + '.js'))
    const viewport = { scrollTop: 0, viewH: 240 }
    const minRows = Math.floor(viewport.viewH / ITEM_HEIGHTS.row)
    const top = h.render({ summary: { changes: changes(entries) } }, viewport)
    assert.equal(top.rows[0].props.item, entries[0])
    // Fill the viewport, allowing room for overscan without rendering the whole list.
    assert.ok(top.rows.length >= minRows && top.rows.length < 50)
    const counts = { ...h.counts }
    const middle = h.render({}, { ...viewport, scrollTop: 60000 })
    assert.deepEqual(h.counts, counts)
    assert.ok(middle.rows.length >= minRows && middle.rows.length < 50)
    assert.ok(middle.rows.every((row) => !top.rows.some((first) => first.props.item === row.props.item)))
  })

  test('indexed marquee excludes headers and ignored files at row boundaries', () => {
    const data = changes([file('a.js'), file('b.js')])
    data.ignored.push(file('dist/'))
    const rows = expandChangeRows(buildChangeStructure(null, projectChangeFiles(null, data).groups, 'flat', 'git'), {}).rows
    const offsets = changeRowOffsets(rows)
    const keyOf = (row) => row.kind === 'row' && row.group !== 'ignored' ? row.key : null
    const first = rows.findIndex((row) => row.key === 'unstaged:a.js')
    assert.deepEqual(marqueeKeysAtOffsets(rows, offsets, offsets[first], offsets[first + 1], keyOf), new Set(['unstaged:a.js']))
    assert.deepEqual(marqueeKeysAtOffsets(rows, offsets, 0, offsets.at(-1), keyOf), new Set(['unstaged:a.js', 'unstaged:b.js']))
  })

  test('switching lists or clearing blanks removes other picks; repeating a selection does no extra work', () => {
    const runtime = hooks()
    const start = client.indexOf('      const [pickEpochs, setPickEpochs] = ')
    const end = client.indexOf('      const [menu, setMenu] = ', start)
    const coordinator = new Function('env', `
      const { useRef, useState, useCallback, useEffect, selectionSetOf } = env;
      return function () {
        const [changeSelection, setChangeSelection] = useState(() => new Set());
        const [pickedCommits, setPickedCommits] = useState(() => new Set());
        const [branchPicks, setBranchPicks] = useState(() => new Set());
        ${client.slice(start, end)}
        return { changeSelection, pickedCommits, branchPicks, pickEpochs, onBranchPicks, onChangeSelection, onCommitPicks };
      };
    `)({ ...runtime.bindings, selectionSetOf })
    const render = () => { runtime.render(coordinator); return runtime.render(coordinator) }
    let state = render()
    state.onBranchPicks(new Set(['local:main']))
    state = render()
    state.onChangeSelection(new Set(['unstaged:a', 'unstaged:b']))
    state = render()
    assert.equal(state.branchPicks.size, 0)
    const epochs = state.pickEpochs, selection = state.changeSelection
    state.onChangeSelection(new Set(['unstaged:b', 'unstaged:a']))
    state = render()
    assert.equal(state.pickEpochs, epochs)
    assert.equal(state.changeSelection, selection)
    state.onCommitPicks(new Set(['hash']))
    state = render()
    assert.equal(state.changeSelection.size, 0)
    state.onChangeSelection(new Set())
    state = render()
    assert.equal(state.pickedCommits.size, 0)
  })

  test('branch-tree keyboard selection reports ownership to the shared picker', () => {
    const start = client.indexOf("      const onTreeKeyDown = (event) => {")
    assert.ok(start >= 0, 'BranchTree keyboard handler must exist')
    const end = client.indexOf("      return E('div', {", start)
    assert.ok(end > start, 'BranchTree keyboard handler must end at the tree render')
    const body = client.slice(start, end)
    /* Ctrl+A / Escape used to set local picks without touching the forwarder,
       so the Panel still believed the change list owned the selection; the
       next row click then left both lists highlighted. */
    const ctrlA = body.slice(body.indexOf("event.key === 'a'"), body.indexOf("event.key === 'Escape'"))
    assert.match(ctrlA, /reportGestureRef\.current = true/, 'Ctrl+A must report the tree as the pick owner')
    assert.match(ctrlA, /setPicks\(new Set\(visibleLeaves/, 'Ctrl+A still selects every visible branch')
    const escape = body.slice(body.indexOf("event.key === 'Escape'"))
    assert.match(escape, /reportGestureRef\.current = true/, 'Escape must report the tree as the pick owner')
    assert.match(escape, /setPicks\(new Set\(\)\)/, 'Escape still clears the tree picks')
  })
})

test('the composer badge splits files added/deleted and lazily sums uncommitted lines (v0.19.12)', () => {
  // Three module-level pure helpers carry the badge. FileSplit reads the
  // status letters the summary ALREADY has (no extra git call): A anywhere
  // (index or worktree) is an addition, D is a deletion, untracked entries
  // ARE additions (git's ?? = to-be-added), renames/conflicts count as
  // neither. Lines sum the packed numstat rows over BOTH passes.
  const sliceOf = (name) => {
    const start = client.indexOf('function ' + name + '(')
    assert.ok(start >= 0, name + ' must exist at module level')
    const end = client.indexOf('\n    function ', start + 10)
    assert.ok(end > start, name + ' must be followed by a sibling function')
    return new Function(client.slice(start, end) + '; return ' + name)()
  }
  const split = sliceOf('composerFileSplitOf')
  const entry = (index, worktree) => ({ path: 'f', index: index, worktree: worktree })
  const changes = { staged: [entry('A', ' '), entry('M', 'M'), entry('D', ' ')], unstaged: [entry(' ', 'D'), entry(' ', 'M')], untracked: ['q1', 'q2', 'q3'], conflicted: [entry('U', 'U')] }
  assert.deepEqual(split({ changes: changes }), { added: 4, deleted: 2 }, 'A/untracked count as additions, D as deletions, M/R-conflict as neither')
  assert.deepEqual(split({ changes: { staged: [], unstaged: [], untracked: [], conflicted: [] } }), { added: 0, deleted: 0 }, 'a clean tree splits to zeros')
  assert.deepEqual(split(null), { added: 0, deleted: 0 })
  // An "added to index, then deleted in the worktree" pair is ONE path —
  // first match wins so the file is never counted twice.
  assert.deepEqual(split({ changes: { staged: [entry('A', 'D')], unstaged: [], untracked: [], conflicted: [] } }), { added: 1, deleted: 0 })

  const linesOf = sliceOf('composerStatsLinesOf')
  const pack = { unstaged: [['a', 1, 2, false], ['b', 0, 3, true]], staged: [['c', 10, 0, false]] }
  assert.deepEqual(linesOf(pack), { additions: 11, deletions: 5 }, 'both passes sum; binary rows carry zeros and add nothing')
  assert.deepEqual(linesOf(null), { additions: 0, deletions: 0 })

  const fingerprint = sliceOf('composerFingerprintOf')
  const head = { head: 'abc123' }
  const fp = (c) => fingerprint(Object.assign({ changes: c }, head))
  const clean = { staged: [entry('M', ' ')], unstaged: [], untracked: [], conflicted: [] }
  assert.ok(fp(clean) !== '', 'a dirty tree has a fingerprint')
  assert.equal(fp(clean), fp({ staged: [entry('M', ' ')], unstaged: [], untracked: [], conflicted: [] }), 'order does not matter (rows sort)')
  assert.ok(fp(clean) !== fp({ staged: [entry('M', ' ')], unstaged: [entry(' ', 'M')], untracked: [], conflicted: [] }), 'a new dirty file invalidates line counts')
  assert.ok(fp(clean) !== fp(Object.assign({ changes: clean }, { head: 'def456' })), 'a new HEAD invalidates line counts (checkout/pull)')
  assert.equal(fingerprint(null), '')

  // Wiring: the compact composer status shows one count + dot; the complete
  // file/line breakdown stays in the tooltip and names only the CURRENT repo.
  assert.match(client, /composerFileSplitOf\(summary\)/, 'the render computes the file split from the live summary')
  assert.match(client, /className: 'board-cs-dot'/, 'the dirty indicator is one small dot')
  assert.match(client, /className: 'board-cs-count'/, 'the count is the only visible number on the bar')
  assert.match(client, /className: 'board-cs-unit'/, 'the human-readable changed unit sits beside the count')
  assert.match(client, /lineStats !== null && lineStats\.root === repoRoot \? lineStats : null/, 'line stats carry the repository root and only live for it')
  assert.match(client, /fill\(t\(\'composer\.fileHint'\)\, \{ a: fileSplit\.added, d: fileSplit\.deleted \}\)/, 'the tooltip names added/deleted file counts')
  assert.match(client, /fill\(t\(\'composer\.linesHint'\)\, \{ ins: linesLive\.additions, del: linesLive\.deletions \}\)/, 'the tooltip sums the line churn')
  // Lazy fetch: never on the ambient tick — only when the fingerprint moves
  // or the slow floor elapses; a clean tree skips numstat entirely.
  assert.match(client, /const COMPOSER_STATS_MS = 90000/, 'the slow floor for in-place line edits exists')
  assert.match(client, /stamp !== statsStampRef\.current \|\| now - statsAtRef\.current >= COMPOSER_STATS_MS/, 'lines refetch on fingerprint move or slow floor only')
  assert.match(client, /if \(count === 0\) \{[\s\S]*?setLineStats\(\{ root: repoRoot, additions: 0, deletions: 0 \}\)/, 'a clean tree zeroes the line badges without a git call')
  assert.match(client, /await request\('stats', \{ cwd: cwd, repoRoot: repoRoot \}\)/, 'the fetch reuses the host read-only stats method')
  assert.match(client, /setLineStats\(Object\.assign\(\{ root: repoRoot \}, composerStatsLinesOf\(pack\)\)\)/, 'the result is tagged with its root before it reaches state')
  // zh/en dictionaries carry both new keys (the key-set equality test pins the rest).
  assert.equal((client.match(/'composer\.fileHint':/g) || []).length, 2)
  assert.equal((client.match(/'composer\.linesHint':/g) || []).length, 2)
  assert.equal((client.match(/'composer\.changedUnit':/g) || []).length, 2)
})

test('the composer change counters open the Git panel on the working-tree diff', () => {
  const start = client.indexOf('const PANEL_REVEAL_TTL_MS')
  assert.ok(start >= 0, 'the panel reveal store must exist at module level')
  const end = client.indexOf('function composerStatusEnabled(', start)
  assert.ok(end > start, 'the reveal store must sit beside the composer store')
  const store = new Function(client.slice(start, end) + '; return { requestPanelReveal: requestPanelReveal, takePanelReveal: takePanelReveal, visiblePanelSeatOf: visiblePanelSeatOf, watchers: panelRevealWatchers, seats: panelSeats, PANEL_REVEAL_TTL_MS: PANEL_REVEAL_TTL_MS }')()
  let notified = 0
  store.watchers.add(() => { notified += 1 })
  store.requestPanelReveal('s1', '/repo/a')
  assert.equal(notified, 1, 'a request wakes the mounted panel tree')
  assert.equal(store.takePanelReveal('s2'), null, 'another session never eats the request')
  const taken = store.takePanelReveal('s1')
  assert.equal(taken === null ? '' : taken.repoRoot, '/repo/a', 'the request carries the repository the pill was showing')
  assert.equal(store.takePanelReveal('s1'), null, 'a request is consumed once')
  const realNow = Date.now
  try {
    store.requestPanelReveal('s1', '/repo/a')
    Date.now = () => realNow() + store.PANEL_REVEAL_TTL_MS + 1
    assert.equal(store.takePanelReveal('s1'), null, 'a stale click never lands on a panel opened much later')
  } finally {
    Date.now = realNow
  }
  store.requestPanelReveal('', '/repo/a')
  assert.equal(store.takePanelReveal(''), null, 'a request without a session is dropped')
  const hiddenSeat = { sessionId: 's1', visible: () => false }
  store.seats.add(hiddenSeat)
  assert.equal(store.visiblePanelSeatOf('s1'), null, 'a hidden panel is not a target for the reveal')
  const shownSeat = { sessionId: 's1', visible: () => true }
  store.seats.add(shownSeat)
  assert.equal(store.visiblePanelSeatOf('s1'), shownSeat, 'a visible panel takes the reveal instead of a second seat opening')
  assert.equal(store.visiblePanelSeatOf('s2'), null, 'seats are scoped to their own session')

  assert.match(client, /className: 'board-cs-stats'/, 'the counters render as one clickable group')
  assert.match(client, /title: panelSeat === null \? t\('diff\.sidebar\.unavailable'\) : changesTitle \+ ' · ' \+ t\('action\.showDiff'\)/, 'the tooltip keeps the breakdown and names the verb')
  assert.match(client, /onClick: panelSeat === null \? undefined : openPanelDiff/, 'clicking the counters is the diff verb')
  assert.match(client, /if \(visiblePanelSeatOf\(sessionId\) !== null\) \{ requestPanelReveal\(sessionId, repoRoot\); return \}/, 'an already-visible panel takes the request instead of a second seat')
  assert.match(client, /openTab\(\{ type: TAB_ID, target: 'right' \}/, 'better-sidebar opens the Git tab on the right')
  assert.match(client, /sidebarRight\.openTab\(NATIVE_KIND\)/, 'the native fallback opens the panel kind')
  assert.match(client, /panelRevealWatchers\.add\(watcher\)/, 'the panel subscribes to the pill request')
  assert.match(client, /panelSeats\.add\(seat\)/, 'mounted panels publish their seat')
  assert.match(client, /if \(request\.repoRoot !== repoRoot\) \{ pickRepo\(request\.repoRoot\); return \}/, 'a request for another repository moves the panel there first')
  assert.match(client, /revealRootRef\.current !== repoRoot \|\| summary === null/, 'the diff waits for the matching summary')
  assert.match(client, /revealRootRef\.current = null\n        showWorkingDiff\(\)/, 'the accept reuses the working-tree diff funnel')
  assert.match(cssRule('.board-cs-stats'), /cursor:pointer/, 'the counters read as clickable')
  assert.match(cssRule('.board-cs-stats:disabled'), /cursor:default/, 'no pointer cursor without a right sidebar')
})

test('the composer counters only trust a better-sidebar seat that can really open', () => {
  const start = client.indexOf('    /* A service that exposes openTab')
  const end = client.indexOf("    /* The pill's own on/off switch", start)
  assert.ok(start >= 0 && end > start, 'the panel seat helpers must have stable markers')
  const targets = (service) => service !== undefined && service !== null && typeof service.openTab === 'function'
    && (service.capabilities === undefined || service.capabilities === null
      || (Array.isArray(service.capabilities) && service.capabilities.indexOf('targetedOpen') >= 0))
  const make = (services) => {
    const reveals = []
    const api = new Function('TAB_ID', 'NATIVE_KIND', 'betterSidebarTargets', 'sidebarServicesOf', 'requestPanelReveal',
      client.slice(start, end) + '; return { gitPanelSeatOf: gitPanelSeatOf, openGitPanel: openGitPanel, betterSidebarPanelOpens: betterSidebarPanelOpens }')(
      'dsh-git-board:panel', 'git-board', targets, () => services, (sessionId, repoRoot) => { reveals.push([sessionId, repoRoot]) })
    return { api: api, reveals: reveals }
  }

  let betterCalls = 0
  const noCapability = make({
    betterSidebar: { capabilityList: [], capabilities: ['other'], openTab: () => { betterCalls += 1 } },
    sidebarRight: undefined,
  })
  assert.equal(noCapability.api.gitPanelSeatOf({}), null, 'targetedOpen is the capability the reveal needs')
  assert.equal(noCapability.api.openGitPanel({}, 's1', '/w', '/r'), false, 'no capability means no fake success')
  assert.equal(betterCalls, 0, 'the untargeted service is never asked to open')
  assert.deepEqual(noCapability.reveals, [], 'a refused open must not leave a reveal request behind')

  let nativeCalls = 0
  const disabledTab = make({
    betterSidebar: {
      capabilities: ['targetedOpen'],
      getTab: () => ({ id: 'dsh-git-board:panel' }),
      isTabEnabled: () => false,
      openTab: () => { betterCalls += 1 },
    },
    sidebarRight: { openTab: () => { nativeCalls += 1 } },
  })
  assert.equal(disabledTab.api.gitPanelSeatOf({}), 'native', 'a disabled better-sidebar tab falls through to the native seat')
  assert.equal(disabledTab.api.openGitPanel({}, 's1', '/w', '/r'), true, 'the native fallback still opens the panel')
  assert.equal(nativeCalls, 1, 'the native sidebar receives the open')
  assert.equal(betterCalls, 0, 'the disabled tab is never asked to no-op')
  assert.deepEqual(disabledTab.reveals, [['s1', '/r']], 'the reveal is requested only after an open succeeds')

  const unregistered = make({
    betterSidebar: { capabilities: ['targetedOpen'], getTab: () => undefined, isTabEnabled: () => true, openTab: () => { betterCalls += 1 } },
    sidebarRight: { openTab: () => { nativeCalls += 1 } },
  })
  const nativeBeforeUnregistered = nativeCalls
  assert.equal(unregistered.api.gitPanelSeatOf({}), 'native', 'an unregistered tab is not a usable better-sidebar seat')
  assert.equal(unregistered.api.openGitPanel({}, 's1', '/w', '/r'), true, 'the native fallback opens when the tab is missing')
  assert.equal(nativeCalls, nativeBeforeUnregistered + 1, 'the missing tab does not block the native open')

  let opened = 0
  const enabled = make({
    betterSidebar: {
      capabilities: ['targetedOpen'],
      getTab: () => ({ id: 'dsh-git-board:panel' }),
      isTabEnabled: () => true,
      openTab: () => { opened += 1 },
    },
    sidebarRight: { openTab: () => { nativeCalls += 1 } },
  })
  assert.equal(enabled.api.gitPanelSeatOf({}), 'betterSidebar', 'an enabled registered tab wins the seat')
  assert.equal(enabled.api.openGitPanel({}, 's1', '/w', '/r'), true, 'the better-sidebar open reports success')
  assert.equal(opened, 1, 'the Git tab is opened once')
  assert.deepEqual(enabled.reveals, [['s1', '/r']], 'the reveal follows the successful better-sidebar open')

  const throwing = make({
    betterSidebar: { capabilities: ['targetedOpen'], getTab: () => ({ id: 'dsh-git-board:panel' }), isTabEnabled: () => true, openTab: () => { throw new Error('boom') } },
    sidebarRight: { openTab: () => { nativeCalls += 1 } },
  })
  const nativeBeforeThrow = nativeCalls
  assert.equal(throwing.api.openGitPanel({}, 's1', '/w', '/r'), true, 'a throwing better-sidebar open falls back to native')
  assert.equal(nativeCalls, nativeBeforeThrow + 1, 'the fallback still runs after a throw')
  assert.deepEqual(throwing.reveals, [['s1', '/r']], 'the fallback owns the reveal request, not the failed attempt')

  const failed = make({
    betterSidebar: { capabilities: ['targetedOpen'], getTab: () => ({ id: 'dsh-git-board:panel' }), isTabEnabled: () => true, openTab: () => { throw new Error('boom') } },
    sidebarRight: undefined,
  })
  assert.equal(failed.api.openGitPanel({}, 's1', '/w', '/r'), false, 'no native fallback means the open fails honestly')
  assert.deepEqual(failed.reveals, [], 'a failed open leaves no request for a panel that never opened')
})

test('long pill names widen to 260px and scroll only on hover, seamlessly (v0.19.13)', () => {
  // The cap widens 150→260; past it the label switches to a duplicated-chunk
  // structure measured after paint, and ONLY :hover starts the marquee —
  // short names keep the plain ellipsis and never animate.
  assert.match(client, /max-width:260px/, 'the label cap is widened to 260px')
  assert.equal((client.match(/ComposerMarqueeName, \{ key:/g) || []).length, 2, 'both pill labels (repo + branch) key the marquee by their text')
  assert.match(client, /ComposerMarqueeName, \{ key: 'repo:' \+ repoName, text: repoName \}/, 'a repo switch remounts the label and drops stale marquee state')
  assert.match(client, /ComposerMarqueeName, \{ key: 'branch:' \+ branchLabel, text: branchLabel \}/, 'a branch switch remounts the label and drops stale marquee state')
  assert.match(client, /function ComposerMarqueeName\(/, 'the marquee name component exists')
  // Overflow detection happens on the real DOM after paint (scrollWidth vs
  // clientWidth); a replaced/unmounted node never re-measures.
  assert.match(client, /box\.scrollWidth > box\.clientWidth \+ 1/, 'overflow is measured against the real box')
  assert.match(client, /if \(boxRef\.current !== box\) return/, 'a replaced node never re-measures')
  assert.match(client, /fonts\.ready/, 'webfont landing re-measures once')
  // The animation lives ONLY in the :hover rule (non-hovering labels are
  // static); duration follows the text width via the CSS custom property.
  assert.match(client, /\.board-cs-mrun:hover \.board-cs-run\{animation:board-cs-marquee var\(--board-cs-marquee-dur,10s\) linear infinite\}/, 'hover alone starts the scroll')
  assert.equal((client.match(/animation:board-cs-marquee/g) || []).length, 1, 'no non-hover animation rule exists')
  assert.match(client, /@keyframes board-cs-marquee\{from\{transform:translateX\(0\)\}to\{transform:translateX\(-50%\)\}\}/, 'the loop translates half the duplicated run (seamless)')
  assert.match(client, /const MARQUEE_PX_PER_S = 28/, 'the scroll speed is a named constant')
  assert.match(client, /box\.scrollWidth \/ 2 : box\.scrollWidth/, 'duration divides the doubled run back to one chunk')
  // CSS: the running label clips (no stale ellipsis) with a right-fade mask
  // hinting at more text; chunks stay on one line with a seam gap.
  assert.match(cssRule('.board-cs-mrun'), /mask-image:linear-gradient/, 'the running label fades at its right edge')
  assert.match(cssRule('.board-cs-mrun .board-cs-chunk'), /padding-right:28px/, 'the seam gap equals the mask fade')
  assert.match(cssRule('.board-cs-mrun .board-cs-run'), /will-change:transform/, 'the scroll rides the compositor')
})


test('panel model picker rides the official model directories (v0.21.0, issue #19)', () => {
  // Host: a blank session (no model route yet) no longer fails the panel
  // button — the first served provider/model becomes the route, the response
  // names it, and a served-empty catalog still refuses with a next step.
  assert.match(host, /async function fallbackRouteOf\(/, 'the served fallback exists')
  assert.match(host, /const fallback = await fallbackRouteOf\(\)/, 'no-route falls back before failing')
  assert.match(host, /source: 'fallback'/, 'the fallback route names itself')
  assert.match(host, /'no-models'/, 'an empty catalog refuses with a next step')
  assert.doesNotMatch(host, /this session has no model route yet/, 'the old no-route text is gone')
  // Client: the picker binds to the official modelDirectories resolver —
  // soft-injected at apply time into a module ref (a bare ctx property read
  // throws "without inject" on a real host: cordis gates EVERY property read
  // behind an inject declaration), resolves the SESSION directory, subscribes,
  // loads on mount, and every choice goes through directory.select — the same
  // state the composer pill and /model write, so the three can never disagree.
  // An older host (or a session with no binding) hides the picker instead of
  // throwing.
  assert.match(client, /function ModelRoutePicker\(/, 'the picker component exists')
  assert.equal((client.match(/E\(ModelRoutePicker, \{ sessionId: props\.sessionId, t: t, ctx: props\.ctx \}\)/g) || []).length, 1, 'the single composer mounts the picker with the locale context')
  assert.match(client, /function modelBadgeTextOf\(ctx, badge\)/, 'listing badges resolve their active language')
  assert.ok(client.includes('t: t, ctx: props.ctx, summary: summary'), 'the panel passes the real context prop into the changes pane')
  assert.ok(!client.includes('t: t, ctx: ctx, summary: summary'), 'the panel never reads a bare ctx variable (crashes the whole view)')
  assert.match(client, /const routeBadge = badgeOf\(routeModel\)/, 'the trigger finds the current model badge')
  assert.match(client, /badgeNode\(model\)/, 'every model row can render its badge')
  assert.match(client, /ctx\.inject\(\['modelDirectories'\], \(mdCtx\) => \{/, 'the resolver arrives through a declared inject')
  assert.match(client, /let modelDirectoriesRef = null/, 'the resolver ref starts hidden')
  assert.match(client, /modelDirectorySubs\.add\(bump\)/, 'mounted pickers re-render when the inject lands')
  assert.match(client, /const resolver = modelDirectoriesRef/, 'the picker reads the injected ref')
  assert.match(client, /resolver\.directoryFor\(sessionId\)/, 'the picker resolves the session directory')
  assert.match(client, /dir\.store\.subscribe\(\(\) => setState\(dir\.store\.getSnapshot\(\)\)\)/, 'the picker subscribes on dir.store after snapshotting')
  assert.match(client, /directory\.load\(\)\.catch/, 'the catalog loads on mount without throwing')
  assert.match(client, /void directory\.select\(selection\)/, 'choices go through directory.select')
  assert.match(client, /ok !== true \|\| directory === null\) return null/, 'an unreachable service hides the picker')
  // Two-level menu: model rows choose provider/model (effort rides the
  // official default), effort rows keep the current route and follow the
  // official effortChoices rule (a 'follow default' row exists exactly when
  // the model has no provider default).
  assert.match(client, /choose\(\{ provider: group\.id, model: model\.id \}\)/, 'model rows choose provider/model only')
  assert.match(client, /choose\(\{ provider: current\.provider, model: current\.model, reasoningEffort: level\.effort \}\)/, 'effort rows keep the current route')
  assert.match(client, /reasoning\.defaultEffort === undefined \? \[\{ key: 'provider-default', effort: undefined/, "a 'follow default' row exists only without a provider default")
  // alpha.4 hides Off for the official DeepSeek providers, exactly like
  // ui-model-selection's OFF_HIDDEN_PROVIDERS / hidesOff; an off provider
  // default still survives so the default stays selectable.
  assert.match(client, /const OFF_HIDDEN_PROVIDERS = new Set\(\['deepseek-account', 'deepseek-official'\]\)/, 'the official hidden-provider set is declared')
  assert.match(client, /const hidesOff = current !== null && OFF_HIDDEN_PROVIDERS\.has\(current\.provider\)/, 'the current provider decides hiding')
  assert.match(client, /filter\(\(row\) => row\.id !== 'off' \|\| row\.id === reasoning\.defaultEffort\)/, 'off is filtered unless it is the provider default')
  assert.match(client, /\.\.\.offeredEfforts\.map/, 'the filtered list feeds the effort rows')
  assert.match(client, /setPane\('model'\)/, 'the menu drills into models')
  assert.match(client, /setPane\('effort'\)/, 'the menu drills into reasoning')
  // Outside close rides pointerdown in capture phase (the v0.19.2 lesson:
  // the change list captures pointerdown for the rubber band).
  assert.match(client, /document\.addEventListener\('pointerdown', close, true\)/, 'outside close is a capturing pointerdown')
  // CSS: the menu reuses the pill menu card (.board-cs-menu) and the trigger
  // carries the picker-specific chrome.
  assert.match(cssRule('.board-mrp-trigger'), /max-width:220px/, 'the trigger cap exists')
  assert.match(cssRule('.board-mrp-menu'), /max-width:300px/, 'the menu narrows to the panel')
  assert.match(cssRule('.board-mrp-error'), /word-break:break-word/, 'errors wrap instead of overflowing')
  // Dictionary: the six picker keys exist in every gate (21 × 6).
  assert.equal((client.match(/'modelRoute\.[\w.]+':/g) || []).length, 12, 'the six picker keys exist in zh and en')
})


test('upstream management: bind, drop and create-tracking from menus (v0.20.0, issue #18)', () => {
  // Host: set/unset go through branch --set-upstream-to / --unset-upstream on
  // a validated ref; creating from a remote ref with track:true rides
  // checkout -b --track so binding happens in the same breath.
  assert.match(host, /git\(root, \['branch', '--set-upstream-to=' \+ upstream, branch\]\)/, 'the set verb uses branch --set-upstream-to')
  assert.match(host, /git\(root, \['branch', '--unset-upstream', branch\]\)/, 'the unset verb uses branch --unset-upstream')
  assert.match(host, /payload\.track === true && start !== undefined\) args\.push\('--track'\)/, 'checkout -b gains --track for remote starts')
  // The write is serialised like every other mutating method.
  for (const method of ['stage', 'unstage', 'discard', 'gitignoreAdd', 'commit', 'checkout', 'branchCreate', 'branchRename', 'branch-upstream']) {
    assert.ok(WRITE_METHODS.has(method), method + ' is a declared write method')
  }
  // Branch-row menu: local rows bind/drop, remote rows create a local branch.
  assert.match(client, /id: 'setUpstream'/, 'branch rows can set an upstream')
  assert.match(client, /id: 'unsetUpstream'/, 'branch rows can drop an upstream')
  assert.match(client, /id: 'createTracking'/, 'remote rows offer create-local-branch')
  // The submenu is built at click time (branches.remote), never at render
  // time — the useCallback deps must not grow a later-defined binding.
  assert.match(client, /run: \(event\) => openMenuAt\(event, branches\.remote\.map/, 'the remote picker is built inside run() at click time')
  assert.match(client, /active: entry\.upstream === remoteEntry\.name/, 'the current upstream is marked active in the submenu')
  // More menu carries the same verbs for the CURRENT branch.
  assert.match(client, /id: 'br-upstream'/, 'the more menu can set the current branch upstream')
  assert.match(client, /id: 'br-unset-upstream'/, 'the more menu can drop the current branch upstream')
  assert.match(client, /disabled: headBranch === '' \|\| remoteBranches\.length === 0 \|\| blocked/, 'set-head verb is gated on a branch and remotes existing')
  assert.match(client, /disabled: headBranch === '' \|\| tracked !== true \|\| blocked/, 'unset-head verb only makes sense when tracking')
  // The dialog prefills the bare branch name and creates with --track.
  assert.match(client, /kind === 'createTracking' \? dialog\.name/, 'the tracking dialog prefills the local name')
  assert.match(client, /startPoint: state\.from, track: true \}\); return \}/, 'the tracking dialog creates with --track')
  // v0.21.2: the tree no longer prints the binding inline — the "→ upstream"
  // text starved the label, so long branch names cut off early. The row title
  // still carries "name → upstream" (one hover away), and the label itself
  // keeps the full remaining width with an ellipsis.
  assert.doesNotMatch(client, /className: 'board-row-upstream'/, 'local rows no longer print the upstream inline')
  assert.doesNotMatch(client, /\.board-row-upstream\{/, 'the inline rule is gone with it')
  assert.match(client, /const where = entry\.upstream === null \|\| entry\.upstream === undefined \? entry\.name : entry\.name \+ ' → ' \+ entry\.upstream/, 'the hover title still carries the binding')
  assert.match(cssRule('.board-row-label'), /text-overflow:ellipsis/, 'the label ellipsises instead of yielding width to a second column')
  // v0.21.2: on a local row the two high-frequency verbs sit 2nd/3rd (right
  // under 签出) instead of past 删除, and the fetch verb is spelled 拉取.
  assert.match(client, /isLocal \? updateItem : null,\n\s+isLocal \? pushItem : null,/, 'local rows put 拉取/推送 right under 签出')
  assert.match(client, /isLocal \? null : updateItem,\n\s+isLocal \? null : pushItem,/, 'remote/tag rows keep the tail placement')
  assert.match(client, /'action\.update': '拉取',/, 'the zh menu label is 拉取')
  assert.equal((client.match(/'action\.update':/g) || []).length, 2, 'zh/en dictionaries carry action.update')
  // v0.21.2: selection paints a frame, never a recolour — the checked-out row
  // keeps its amber; and both seats learn about a switch immediately instead
  // of waiting for the 30s poll.
  assert.match(client, /\.board-row-head\.board-row-selected\{color:var\(--dsw-alias-state-warn-primary/, 'a selected HEAD row keeps the amber label')
  assert.match(client, /body\[data-ds-dark-theme\] \.board-row-selected\{background:rgba\(0,0,0,\.55\)\}/, 'the dark theme paints a black selection frame')
  assert.match(client, /function notifyBranchSwitched\(sessionId, repoRoot, source\)/, 'the branch notifier names the acting seat')
  assert.match(client, /notifyBranchSwitched\(sessionId, repoRoot, 'panel'\)/, 'in-panel writes refresh the composer pill')
  assert.match(client, /notifyBranchSwitched\(sessionId, repoRoot, 'composer'\)/, 'a composer checkout refreshes the panel')
  assert.match(client, /if \(sid !== sessionId \|\| source === 'panel'\) return/, 'the panel skips its own broadcast')
  assert.match(client, /if \(sid !== sessionId \|\| source === 'composer'\) return/, 'the composer skips its own broadcast')
  assert.match(client, /if \(repoRoot === null \|\| root !== repoRoot\) return/, 'the panel only follows a branch move in the repo on screen')
  // v0.21.2: the flat/by-directory view is a habit, not tab state — one
  // localStorage home read on mount, both writers go through the wrapper.
  assert.match(client, /const CHANGES_GROUP_KEY = 'dsh-git-board\.groupBy\.v1'/, 'the changes view mode has its own localStorage home')
  assert.match(client, /useState\(readChangesGroupBy\)/, 'the mode is seeded from that home on every mount')
  assert.match(client, /setGroupByState\(value\)\n\s+rememberChangesGroupBy\(value\)/, 'every writer persists the mode')
  assert.match(client, /onGroupBy: setGroupBy/, 'the panel and the ⋯ menu share the persisting writer')
  // Dictionary: 21 gates for all six new keys (key-set equality test pins parity).
  for (const key of ['action.setUpstream', 'action.unsetUpstream', 'action.createLocalBranch', 'prompt.createTracking', 'more.setUpstreamHead', 'more.unsetUpstreamHead']) {
    assert.equal((client.match(new RegExp("'" + key.replace(/\./g, '\\.') + "':", 'g')) || []).length, 2, 'zh/en dictionaries carry ' + key)
  }
})

test('clicking a changed file shows its diff in every chrome (v0.25.1)', () => {
  // User report (right column): clicking a changed file did nothing visible.
  // The row handler only selected, and the compact chrome had no diff pane at
  // all, so the patch that was already fetched had nowhere to render.
  assert.match(client, /onDblClick: stableOnDiff/,
    'a double-click on a changed file opens its diff')
  assert.match(client, /const stableOnDiff = useCallback\(\(item, group\) => \{[\s\S]{0,180}latestPropsRef\.current\.onDiff/,
    'the row keeps a stable diff handler while calling the latest parent closure')
  assert.match(client, /'board-diff-pane' \+ \(fill === true \? ' board-diff-pane-fill' : ''\)/,
    'the compact chrome can render a filling diff pane')
  assert.match(client, /const diffActive = splitTab === 'diff' && fillDiff !== null/,
    'the diff is a tab beside the history window (v0.26.0)')
  // v0.26.3: switching tabs must not unmount the history list — it used to lose
  // its scroll position and the commit detail its expanded state.
  assert.match(client, /const tabPane = \(active, node\) => node === null \? null : E\('div', \{ className: 'board-tab-pane' \+ \(active === true \? '' : ' board-tab-pane-hidden'\) \}, node\)/,
    'both tab bodies stay mounted, the inactive one just hides')
  assert.match(client, /'\.board-tab-pane\{display:flex;flex-direction:column;flex:1;min-height:0;min-width:0\}'/,
    'the pane wrapper fills the tab window')
  assert.match(client, /'\.board-tab-pane-hidden\{display:none\}'/,
    'and the hidden pane keeps its scrollTop')
  assert.match(client, /'data-action': 'diff-tab'/, 'the compact chrome has a diff tab')
  assert.match(client, /'data-action': 'history-tab'/, 'and a history tab next to it')
  assert.match(client, /tabPane\(navTab === 'changes', combinedChangesHistoryPane\)/,
    'changes and history share one combined view in narrow chromes')
  assert.match(client, /compact: \['tree', 'changes'\]/,
    'the compact chrome hands its divider to the changes list, not the tabbed diff')
  // v0.26.1: the stacked chrome (400–600px, the native right sidebar's bread and
  // butter) got the same treatment — the diff is a TAB there too, not a window
  // squeezed in at the bottom under a shrinking history list.
  assert.match(client, /stack: \['tree', 'changes'\]/,
    'the stacked chrome hands its divider to the changes list as well')
  assert.match(client, /board-body-stack[\s\S]{0,200}narrowStackBody/,
    'the stacked chrome renders the unified icon-switched body')
  assert.match(client, /E\('div', \{ className: 'board-pane board-pane-main' \},\s*conflictView !== null/,
    'the three-column chrome hosts conflict editor, commit detail, history and diff in the main pane')
  assert.match(client, /const diffPaneOf = \(fill\) => [^\n]*style: fill === true \? null : paneStyle\('diff'\)/,
    'the split pane still consumes the stored size')
  assert.match(client, /setSelectedPath\(seed\.path === undefined \? null : seed\.path\)/,
    'the inline diff header names the file it shows')
})

test('the diff request is single-flight, and untracked files keep their patch (v0.26.3)', () => {
  // v0.25.1 made the row's single click open the diff, but the row still had
  // onDoubleClick wired to the same handler: a double click fired three
  // requests and the responses raced (an older patch could land last and paint
  // the wrong file under the new title).
  assert.match(client, /const diffSeq = useRef\(0\)/, 'each diff request gets a stamp')
  assert.match(client, /if \(key === diffLast\.current\.key && now - diffLast\.current\.at < 400\) return/,
    'the burst a double click produces is deduped')
  assert.equal((client.match(/if \(diffSeq\.current !== run\) return/g) || []).length, 2,
    'a stale response may not write the patch nor the error')
  assert.match(client, /if \(diffSeq\.current === run\) setPatchLoading\(false\)/,
    'and only the newest request clears the spinner')
})

test('the inline diff can add a right-sidebar view without closing itself (issue #28)', () => {
  // The inline pane stays mounted: this is a second view of the SAME diff, not
  // a replacement for the panel's own split / wrap surface (#22).
  assert.match(client, /function hasRightSidebar\(ctx\)/, 'the button needs one capability probe')
  assert.match(client, /const openDiffInSidebar = useCallback\(\(\) => \{/, 'the hand-off is one action, not a toggle')
  assert.match(client, /services\.betterSidebar\.openTab\(\{[\s\S]*?target: 'right'/,
    'better-sidebar tabs are pinned to the right dock, not the click container')
  assert.match(client, /services\.betterSidebar\.openTab\(\{[\s\S]*?title: t\('diff\.codeLabel'\)/,
    'the reused right-dock page gets a generic title, never the first file\'s stale name')
  assert.match(client, /previewStore\.set\(nativePreviewSeedOf\(target, scopeObject\)\)/,
    'the native preview tab gets the same target seed')
  // better-sidebar's diff ref has no file slot: a commit FILE must go native
  // first, or the tab would silently widen to the whole commit.
  assert.match(client, /target\.commitHash !== null && target\.path !== ''[\s\S]*?openNative\(\) \|\| openBetter\(\)/,
    'a commit file prefers the native hash+path tab')
  assert.match(client, /: \(openBetter\(\) \|\| openNative\(\)\)/,
    'a worktree file prefers the richer better-sidebar diff surface')
  // The header follows the file the multi-file selector is showing, and the
  // effect runs before LineDiff's early returns so hook order stays legal.
  assert.match(client, /const shownDiffPath = diffPath === null \? \(selectedPath === null \? '' : selectedPath\) : diffPath/,
    'the header path mirrors the active file')
  assert.match(client, /E\('span', \{ className: 'board-mono board-diff-path' \}, diffPathCrumbs\)/,
    'the header renders the mirrored path as per-level crumbs')
  assert.match(client, /onContextMenu: \(event\) => \{ event\.preventDefault\(\); diffPathMenu\(event, prefix, isFolder\) \}/,
    'every path level opens the folder/file menu on right-click')
  assert.match(client, /label: fill\(t\('menu\.discardFolderN'\), \{ n: total \}\)/,
    'a path level can discard its whole subtree')
  assert.match(client, /props\.onActiveFile\(file\.path\)/, 'LineDiff reports the active file, not the row that opened it')
  assert.match(client, /onActiveFile: setDiffPath/, 'the inline DiffBody forwards that report')
  // Disabled, never a silent failure: the wrapper carries the reason so a
  // disabled button (which cannot show a native title) still explains itself.
  assert.match(client, /className: 'board-diff-action', title: sidebarBlocked === null \? t\('diff\.sidebar\.open'\) : sidebarBlocked/,
    'the wrapper title carries either the action or the reason')
  assert.match(client, /disabled: sidebarBlocked !== null/, 'unavailable and loading both disable the button')
  assert.ok(client.includes("'.board-diff-action{display:inline-flex;flex:none;align-items:center}'"), 'the action sits flush in the head row')
  for (const key of ['diff.sidebar.open', 'diff.sidebar.unavailable', 'diff.sidebar.loading', 'diff.sidebar.failed']) {
    assert.equal((client.match(new RegExp("'" + key.replace(/\./g, '\\.') + "':", 'g')) || []).length, 2,
      'zh/en dictionaries carry ' + key)
  }
})

test('the diff placement is three-way and the dock verbs degrade visibly (issue #28)', () => {
  // One boolean could only answer "inside or outside", never "where", so the
  // settings card now writes a string field and ONE helper answers at click
  // time — the card and the click path must never disagree.
  assert.match(client, /const stored = values\.diffPlacement/,
    'the placement helper reads the string field first')
  assert.match(client, /if \(stored === 'inline' \|\| stored === 'sidebar' \|\| stored === 'dock'\) return stored/,
    'only the three known placements are accepted')
  assert.match(client, /return values\.inlineDiff === false \? 'sidebar' : 'inline'/,
    'a document written before the field existed still migrates (old off = sidebar)')
  assert.match(client, /if \(placement === 'dock' && typeof props\.openDiffExternal === 'function'\)/,
    'the bottom workbench is asked only under the dock answer')
  // better-sidebar publishes its capability list as "features"; reading the
  // retired "capabilities" name made both gates vacuous.
  assert.match(client, /Array\.isArray\(service\.features\)/,
    'the capability gate reads the published list name')
  assert.match(client, /list\.indexOf\('targetedOpen'\) >= 0/,
    'a base without targetedOpen never receives a target field')
  assert.match(client, /if \(list !== null && list\.indexOf\('openFile'\) < 0\) return null/,
    'opening a file requires the openFile feature')
  // The dock is an editor tab, so a repo-relative path must become absolute.
  assert.match(client, /if \(leaf\.charAt\(0\) === '\/' \|\| \/\^\[A-Za-z\]:\[\\\\\/\]\/\.test\(leaf\)\) return leaf/,
    'an already-absolute path is left alone (POSIX and Windows)')
  // Host file-preview address grammar (workspace-path/file-address.ts): only the
  // drive colon survives decoding, every other segment is encoded normally.
  assert.match(client, /const encodeSegment = \(segment\) => encodeURIComponent\(segment\)\.replace\(\/%3A\/gi, ':'\)/,
    'the address keeps a Windows drive colon readable')
  assert.match(client, /'dsh-resource:\/\/file\/session\/' \+ encodeSegment\(/,
    'the preview address matches the host grammar')
  // No silent no-op (the exact complaint): a seat without a file-capable dock
  // renders a disabled entry carrying the reason, and a throwing dock reports.
  assert.match(client, /disabled: true, reason: t\('diff\.openFile\.unavailable'\)/,
    'a seat without a file-capable dock shows why, not a dead click')
  assert.match(client, /catch \(error\) \{ setNote\(t\('diff\.openFile\.failed'\)\) \}/,
    'a refused open reports instead of swallowing')
  assert.match(client, /if \(dock === null\) return\n\s+try \{ dock\.openFile\(\{ sessionId: seed\.sessionId, cwd: seed\.cwd \}/,
    'the preview open-file button falls back to the dock instead of returning silently')
  for (const key of ['settings.diff.placement', 'settings.diff.placementHint', 'settings.diff.placeInline',
    'settings.diff.placeSidebar', 'settings.diff.placeDock', 'action.openInSidebar',
    'diff.openFile.unavailable', 'diff.openFile.failed']) {
    assert.equal((client.match(new RegExp("'" + key.replace(/\./g, '\\.') + "':", 'g')) || []).length, 2,
      'zh/en dictionaries carry ' + key)
  }
})

test('every repository in the workspace gets its own card (issue #37)', () => {
  // One bound repository at a time forced a pick → stage → message → commit loop
  // per repository, and a commit was easy to forget. The overview renders one
  // card per repository; the host routes already take { cwd, repoRoot }, so each
  // card drives them on its own and the session binding is never touched.
  assert.match(client, /const VIEW_MODE_KEY = 'dsh-git-board\.view\.v1'/,
    'the mode is remembered per browser, like the tree and pane state')
  assert.match(client, /return raw === 'all' \? 'all' : 'repo'/,
    'anything unrecognised falls back to the single-repository view (the default)')
  assert.match(client, /function writeViewMode\(mode\) \{/,
    'the key is written in exactly one place')
  assert.match(client, /const ALL_SUMMARY_CONCURRENCY = 2/,
    'a dozen repositories must not start a dozen git index reads at once')
  assert.match(client, /function summaryChangeTotal\(summary\) \{/,
    'the roll-up count and every per-card count share one total')

  // Per-card state is the whole point: one shared selection would act on files
  // of the wrong repository, and one shared fold would collapse untouched trees.
  const card = client.slice(client.indexOf('function RepoCard(props)'), client.indexOf('function AllRepos(props)'))
  assert.ok(card.length > 0, 'RepoCard sits before AllRepos')
  assert.match(card, /const base = useMemo\(\(\) => \(\{ cwd: repo\.path, repoRoot: repo\.path \}\)/,
    'every card drives the host routes on its own checkout')
  assert.match(card, /const \[groupBy, setGroupBy\] = useState\('flat'\)/, 'grouping is per card')
  assert.match(card, /const \[selection, setSelection\] = useState\(\(\) => new Set\(\)\)/, 'selection is per card')
  assert.match(card, /hideHeader: true,/, 'the card brings its own header, so ChangesPanel hides its own')
  assert.match(card, /onCommit: \(message, amend, push\) => run\('commit', \{ message: message, amend: amend, push: push === true, confirm: push === true \}\)/,
    'commit-and-push keeps its confirm contract inside a card')
  assert.match(card, /cardRequest\('diff', \{ path: item\.path, staged: group === 'staged', untracked: group === 'untracked' \}\)/,
    'a file opens that repository\'s own patch')
  assert.match(card, /onBulkStage: \(\) => \{ const groups = selectionGroups\(\)/,
    'bulk verbs resolve the card\'s own selection')
  assert.ok(card.indexOf('onBulkDiscard') < 0,
    'multi-discard stays out of a card: a mixed tracked/untracked batch needs the grouped confirm the panel owns')
  assert.match(card, /props\.onMenu\(event, items\)/, 'card menus reuse the panel\'s clamped overlay surface')

  // A discard inside a card overwrites the working tree just like one in the
  // panel, so invariant 15 holds there too: the host hands back a snapshot id,
  // the toast offers to use it, and the undo call goes to THAT repository.
  assert.match(card, /const cardUndo = async \(undoId\) => \{/,
    'a card discard keeps the undo handle reachable')
  assert.match(card, /cardRequest\('undoApply', \{ id: undoId \}\)/,
    'undo applies against the card\'s own checkout, not the panel binding')
  assert.match(card, /actionLabel: t\('toast\.undo'\)/, 'the card toast offers the undo verb')
  assert.match(card, /toast\.discardNoUndo/, 'a declined snapshot is reported instead of promised')
  assert.match(client, /onToast: pushToast,/, 'cards hand their toasts to the one panel-level stack')
  assert.match(client, /onUndoDone: dropUndoToast,/, 'undoing from a card retires its toast')

  const all = client.slice(client.indexOf('function AllRepos(props)'), client.indexOf('function Panel(props)'))
  assert.ok(all.length > 0, 'AllRepos sits before Panel')
  assert.match(all, /request\('changes', \{ cwd: path, repoRoot: path \}\)/,
    'the overview reads only status rows for each repository')
  assert.doesNotMatch(all, /request\('(summary|stats)'/, 'the overview does not request full summary or deferred stats')
  assert.equal(WRITE_METHODS.has('changes'), false, 'the read-only changes method does not enter the write queue')
  assert.match(all, /jobs\.active < ALL_SUMMARY_CONCURRENCY/, 'the fan-out is bounded')
  assert.match(all, /jobs\.queued\.indexOf\(path\) >= 0 \|\| jobs\.running\.indexOf\(path\) >= 0/,
    'a manual refresh and the schedule never double-read one repository')
  assert.match(all, /if \(mountedRef\.current !== true \|\| generationRef\.current !== generation\) return/,
    'a stale answer never overwrites a card from a newer generation')
  assert.match(all, /cleanOut\.push\(repo\)/, 'a clean repository folds into one line instead of an empty card')

  // One top bar per mode; the repository verbs belong to the cards, not the bar.
  const allBar = client.slice(client.indexOf('const allTopBar ='), client.indexOf('const topBar = allMode'))
  assert.ok(allBar.length > 0, 'the overview header exists')
  assert.match(allBar, /board-all-count/, 'the overview header carries the roll-up count')
  assert.ok(allBar.indexOf('RepoSelect') < 0, 'the repository switcher is gone in the overview')
  assert.match(client, /const topBar = allMode === true \? allTopBar : repoTopBar/, 'one top bar per mode')
  assert.match(client, /columns === true \|\| repoRoot === null \|\| allMode === true \? null : renderRail\(false\)/,
    'the horizontal rail is hidden while the overview is up')
  assert.match(client, /columns === true && repoRoot !== null && allMode !== true \? renderRail\(true\) : null/,
    'and so is the vertical one')
  assert.match(client, /if \(next === 'repo' && repoRoot !== null\) void refresh\(\)/,
    'coming back re-reads the bound repository it never refreshed')

  assert.ok(client.includes("'.board-all-grid{display:flex;flex-wrap:wrap;justify-content:flex-start;align-items:flex-start;gap:14px}'"),
    'cards wrap into bounded columns from one shared grid')
  assert.ok(client.includes("'.board-all-grid > .board-all-card,.board-all-grid > .board-all-clean{box-sizing:border-box;flex:1 1 440px;width:auto;min-width:0;max-width:500px}'"),
    'dirty and clean cards share the same capped width; a trailing card never stretches to the full row')
  assert.ok(client.includes("'.board-all-card{position:relative;"), 'cards are positioned inside the panel (no fixed overlays)')
  assert.ok(client.includes("'.board-all-diff .board-lf-body{max-height:300px}'"), 'a card diff scrolls inside its own box')
  assert.ok(client.includes("'.board-icon-btn.board-viewmode{gap:4px;width:auto;padding:0 6px;flex:none;color:var(--dsw-alias-label-secondary)}'"),
    'the overview toggle outranks the 20px icon-button width (PR #41)')
  for (const key of ['all.show', 'all.back', 'all.summary', 'all.retry', 'all.open']) {
    assert.equal((client.match(new RegExp("'" + key.replace(/\./g, '\\.') + "':", 'g')) || []).length, 2,
      'zh/en dictionaries carry ' + key)
  }
})

test('changes folder heads and the diff path expose folder-scoped verbs', () => {
  // A folder head used to be a plain collapse toggle: only a single row could
  // be discarded or ignored. Folder heads, every level of a multi-file diff
  // path and the row menu now resolve the same repo-relative subtree.
  assert.match(client, /props\.onFolderMenu\(event, row\.dir, row\.group\)/,
    'a folder head right-click hands over the folder path')
  assert.match(client, /group: group, dir: '', id: id/,
    'the repository root head is a folder target too')
  assert.match(client, /const changeGroupsUnder = useCallback\(\(folder\) => \{/,
    'folder verbs resolve every group below one path')
  assert.match(client, /entry\.path\.startsWith\(folder \+ '\/'\)/,
    'the subtree match is path-segment safe, not a bare string prefix')
  assert.match(client, /const folderMenu = useCallback\(\(event, folder, group\) => \{/,
    'folder heads and diff path levels share one menu builder')
  assert.match(client, /label: fill\(t\('menu\.discardFolderN'\), \{ n: total \}\), run: \(\) => openDiscardManyDialog\(groups\)/,
    'discard is scoped to the resolved subtree')
  assert.match(client, /const groups = scope === undefined \? changeSelectionGroups\(\) : scope/,
    'the existing multi-select discard dialog accepts that scope')
  assert.match(client, /addToGitignore\(folder, true\)/, 'folder entries add a directory pattern')
  assert.match(client, /void run\('gitignoreAdd', \{ path: target, directory: directory === true \}\)/,
    'the client calls the registered host write method')
  assert.match(client, /group === 'untracked' \? \[\{ id: 'gitignore', icon: 'eyeOff'/,
    'only an untracked path gains anything from .gitignore')
  assert.match(client, /onFolderMenu: folderMenu/, 'the panel wires the folder menu into ChangesPanel')
  assert.match(client, /diffContext === null \|\| diffContext\.kind !== 'worktree'/,
    'a commit diff path only copies: discard/gitignore act on the working tree')
  for (const key of ['menu.addGitignore', 'menu.stageFolderN', 'menu.unstageFolderN', 'menu.discardFolderN', 'menu.copyFolder', 'toast.gitignoreAdded', 'toast.gitignoreExists']) {
    assert.equal((client.match(new RegExp("'" + key.replace(/\./g, '\\.') + "':", 'g')) || []).length, 2,
      'zh/en dictionaries carry ' + key)
  }
})

test('repo and branch switchers search on type and fold slash namespaces (v0.27.0)', () => {
  // User report: with many clones and many fix/… branches the two pills were
  // flat, unsearchable lists. SearchPicker is the shared body of BOTH the
  // panel header switchers and the composer pills, so the tree/filter logic
  // lives once and every entry point gets it.
  const start = client.indexOf('function SearchPicker(props)')
  assert.ok(start >= 0, 'SearchPicker must exist at module level')
  const end = client.indexOf('\n    /* Lets the user choose', start)
  assert.ok(end > start, 'SearchPicker must precede the rail settings')
  const picker = client.slice(start, end)
  assert.match(picker, /const mode = props\.mode === 'branch' \? 'branch' : 'repo'/, 'one component serves both kinds')
  assert.match(picker, /matches\(repo\.path\) === false && matches\(repo\.sub\) === false && matches\(repo\.branch\) === false/,
    'repositories match by name, path, clone directory and branch')
  assert.match(picker, /String\(entry\.name\)\.split\('\/'\)/, 'branches split on / into folders')
  assert.match(picker, /const open = query !== '' \|\| folded\[id\] !== true/, 'typing forces every folder open so matches cannot hide')
  assert.match(picker, /event\.key === 'ArrowDown' \|\| event\.key === 'ArrowUp'/, 'arrow keys move the active row')
  assert.match(picker, /event\.key === 'Enter'/, 'Enter picks the active row')
  assert.match(picker, /'aria-label': mode === 'repo'/, 'the search field is labelled for screen readers')
  // Wiring: both header pills open through openPickerAt, both composer pills
  // render SearchPicker with their own key (so switching mode remounts state).
  assert.match(client, /openPickerAt\(event, 'repo'\)/, 'the header repo pill opens the picker')
  assert.match(client, /openPickerAt\(event, 'branch'\)/, 'the header branch pill opens the picker')
  assert.match(client, /body: E\(SearchPicker, \{/, 'the panel picker rides the context-menu surface')
  assert.match(client, /key: 'composer-repo'/, 'the composer repo pill has its own picker instance')
  assert.match(client, /key: 'composer-branch'/, 'the composer branch pill has its own picker instance')
  // 21 gates: the two new keys must not exist only in zh/en.
  for (const key of ['repo.filter', 'picker.empty']) {
    assert.equal((client.match(new RegExp("'" + key.replace(/\./g, '\\.') + "':", 'g')) || []).length, 2, 'zh/en dictionaries carry ' + key)
  }
  // v0.27.1: the composer picker rides dsh-any-background's input-tier fill.
  // v0.27.2: the menu must not re-declare --dsw-alias-bg-layer-* (it inherits
  // into the search field and pins it opaque), and the field itself paints no
  // fill so it fades with the popover like the panel's commit box.
  // A low-alpha fill alone is too ghostly over a busy wallpaper, so the picker
  // stacks the plugin fill one extra time. The second layer is transparent
  // without the plugin, leaving the stock opaque fallback untouched. It must
  // not depend on html.dab-input-frost: the user can keep input blur at 0
  // while still wanting a readable menu surface.
  const pickerCard = cssRule('.board-cs-menu.board-cs-picker')
  assert.match(pickerCard, /background-color:var\(--dsh-any-op-menu-cordis,var\(--dsw-static-neutral-bluish-00,#fff\)\)/,
    'the picker keeps the plugin transparency variable and a theme-safe fallback')
  assert.match(pickerCard, /background-image:linear-gradient\(var\(--dsh-any-op-menu-cordis,transparent\),var\(--dsh-any-op-menu-cordis,transparent\)\)/,
    'the picker stacks the plugin fill once so a low-alpha menu still reads as a surface')
  assert.doesNotMatch(pickerCard, /backdrop-filter/,
    'the picker must not install a second backdrop root; data-cordis-panel already blurs')
  assert.equal(client.includes("'.dab-input-frost .board-cs-menu.board-cs-picker{"), false,
    'the surface must not depend on the input-frost marker (blur can be 0)')
  const menuCard = cssRule('.board-cs-menu')
  assert.doesNotMatch(menuCard, /--dsw-alias-bg-layer-[12]:/,
    'the menu must not pin the host layer tokens into every child')
  assert.match(menuCard, /background-color:var\(--dsh-any-op-menu-cordis,var\(--dsw-static-neutral-bluish-00,#fff\)\)/,
    'the menu surface falls back to the light static token, not a child-pinned alias')
  const menuDark = cssRule('body[data-ds-dark-theme] .board-cs-menu')
  assert.match(menuDark, /--dsw-static-neutral-bluish-850/,
    'the dark menu keeps its own static fallback (issue #15)')
  const pickSearch = cssRule('.board-pick-search')
  assert.match(pickSearch, /background:transparent/, 'the sticky search strip paints no extra surface')
  const pickInput = cssRule('.board-pick-input')
  assert.match(pickInput, /background:transparent/, 'the search field is glass over the menu, not a white box')
})

test('repo binding and patch headers resolve the workspace checkout and quoted paths (issues #30/#31)', () => {
  const coreBetween = (startMarker, endMarker) => {
    const start = client.indexOf(startMarker)
    const end = client.indexOf(endMarker)
    assert.ok(start >= 0 && end > start, 'markers must survive: ' + startMarker)
    return client.slice(start, end)
  }
  const repoCore = new Function(coreBetween('/* ---- workspace repo pick core ----', '/* ---- end workspace repo pick core ----')
    + '; return workspaceRepoOf')()
  // A cwd inside a checkout reports the CHECKOUT row, not its own path:
  // binding the panel to the subdirectory made every patch path relative to
  // the wrong root and the diff pane went blank (issue #30).
  assert.equal(repoCore({ cwd: '/repo/sub', isRepo: true, repos: [{ kind: 'nested', path: '/repo/sub' }, { kind: 'workspace', path: '/repo' }] }), '/repo')
  assert.equal(repoCore({ cwd: '/repo/sub', isRepo: true, repos: [{ kind: 'nested', path: '/repo/sub' }] }), null)
  assert.equal(repoCore({ repos: [{ kind: 'workspace', path: '' }] }), null)
  assert.equal((client.match(/const workspace = workspaceRepoOf\(data\)/g) || []).length, 3, 'prewarm, panel and composer all bind through the workspace row')
  assert.equal((client.match(/extraPaths: readManualRepos\(sessionId\)/g) || []).length, 3, 'every repos request carries the session manual list')
  const patchCore = new Function(coreBetween('/* ---- patch path core ----', '/* ---- end patch path core ----')
    + '; return unquotePatchPath')()
  assert.equal(patchCore('b/plain.txt'), 'b/plain.txt', 'an unquoted path is untouched')
  assert.equal(patchCore('"b/5-\\345\\216\\237\\345\\236\\213.txt"'), 'b/5-原型.txt', 'octal runs decode as UTF-8 bytes')
  assert.equal(patchCore('"b/a\\tb"'), 'b/a\tb', 'C escapes decode')
  assert.equal(patchCore('"b/a\\"b"'), 'b/a"b', 'an escaped quote decodes')
  assert.equal(patchCore('"b/a\\\\b"'), 'b/a\\b', 'an escaped backslash decodes')
  assert.match(client, /const raw = unquotePatchPath\(line\.slice\(4\)\)/, 'splitPatchFiles decodes the +++ header before stripping b/')
  assert.match(client, /current\.path = raw === '\/dev\/null'/, 'the /dev/null sentinel still wins after decoding')
})

test('closing a diff invalidates the in-flight response and the dedupe window (v0.27.0)', () => {
  // PR #24's diff pane cleared the patch but not diffSeq/diffLast: a response
  // already in flight could repaint the closed pane, and reopening the same
  // file inside the 400ms guard was silently swallowed.
  assert.match(client, /const resetDiff = useCallback\(\(\) => \{\s*diffSeq\.current \+= 1\s*diffLast\.current = \{ key: '', at: 0 \}/,
    'resetDiff bumps the request stamp and clears the double-click window')
  assert.match(client, /const closeDetail = useCallback\(\(\) => \{\s*setView\('history'\)\s*setSelectedPath\(null\)\s*resetDiff\(\)/,
    'the drawer close funnel cancels a pending patch request')
  assert.match(client, /onBack: closeDetail/, 'leaving commit detail goes through that funnel')
  assert.match(client, /onClick: \(\) => \{ resetDiff\(\); setSelectedPath\(null\); setSplitTab\('history'\) \}/,
    'closing the diff pane cancels a pending patch request')
  assert.match(client, /entry\.run = \(\) => setView\(view === 'worktrees' \? 'history' : 'worktrees'\)/,
    'switching worktrees in columns keeps an already loaded diff for the return trip')
  assert.doesNotMatch(client, /entry\.run = \(\) => \{ setPatch\(''\)/, 'no clear path bypasses resetDiff')
})

test('the commit detail integrates into the navigation stack instead of a floating overlay drawer', () => {
  assert.match(client, /const historyPane = E\(HistoryList, \{/, 'the history list is unconditional')
  assert.match(client, /const commitDetailView = view === 'detail'/, 'commit detail is built as a first-class view')
  assert.match(client, /const detailOverlay = null/, 'no floating overlay drawer covers the history list')
  assert.match(client, /onBack: closeDetail/, 'leaving commit detail closes through the reset funnel')
})

test('the topbar undo menu uses the recent clock glyph (issue #44)', () => {
  // The undo MENU and the refresh action were the same 300-degree ring with a
  // bent tip at 13px. The menu now carries a clock; the undo verb keeps its
  // arrow.
  const table = client.slice(client.indexOf('const ICONS = {'), client.indexOf('const NATIVE_ID'))
  assert.match(table, /recent: \['M8 3\.3a4\.7 4\.7 0 1 0 0 9\.4/, 'the clock glyph is in the icon table')
  assert.match(table, /undo: \['M5 6H2V3'/, 'the undo arrow is unchanged')
  const topbar = client.slice(client.indexOf('const repoTopBar = E'), client.indexOf('const allTopBar = E'))
  assert.match(topbar, /openUndoMenu\(event\)[\s\S]*?name: 'recent'/, 'the menu button draws the clock')
  assert.doesNotMatch(topbar, /name: 'undo'/, 'the menu button no longer draws the undo arrow')
})

test('the commit menu offers an explicit view-changed-files entry (issue #43)', () => {
  // The entry that opens the detail drawer was labelled "Commit details"; the
  // issue asks for a discoverable "View changed files" action in the context
  // menu. Every dictionary carries the new label.
  assert.match(client, /\{ id: 'details', icon: 'file', tone: 'primary', label: t\('action\.viewFiles'\), run: \(\) => \{ void selectCommit\(commit\) \} \}/,
    'the commit context menu names the changed-files entry')
  const occurrences = client.split("'action.viewFiles'").length - 1
  assert.ok(occurrences >= 2, 'action.viewFiles must exist in ZH + EN + every LOCALES entry (saw ' + occurrences + ')')
})

test('virtual list constants and CSS row heights are locked together by border-box', () => {
  const historyHeight = /const HISTORY_ROW_H = (\d+)/.exec(client)
  const itemHeights = /const ITEM_HEIGHTS = \{ group: (\d+), folder: (\d+), row: (\d+) \}/.exec(client)
  assert.ok(historyHeight !== null, 'HISTORY_ROW_H must stay greppable')
  assert.ok(itemHeights !== null, 'ITEM_HEIGHTS must stay greppable')
  const history = Number(historyHeight[1])
  const heights = { group: Number(itemHeights[1]), folder: Number(itemHeights[2]), row: Number(itemHeights[3]) }
  assert.equal(history, 28, 'history row height is 28px')
  assert.deepEqual(heights, { group: 22, folder: 22, row: 24 }, 'change-list fixed heights are 22/22/24px')

  const commit = cssRule('.board-commit')
  assert.match(commit, /height:28px/, 'history rows render at HISTORY_ROW_H')
  assert.match(commit, /box-sizing:border-box/, 'history row height includes padding')
  const group = cssRule('.board-group-head')
  assert.match(group, /height:22px/, 'group heads render at ITEM_HEIGHTS.group')
  assert.match(group, /box-sizing:border-box/, 'group head height includes padding')
  const folder = cssRule('.board-folder-head')
  assert.match(folder, /height:22px/, 'folder heads render at ITEM_HEIGHTS.folder')
  assert.match(folder, /box-sizing:border-box/, 'folder head height includes padding')
  const fileRow = cssRule('.board-row-file')
  assert.match(fileRow, /height:24px/, 'file rows render at ITEM_HEIGHTS.row')
  assert.match(fileRow, /box-sizing:border-box/, 'file row height includes padding')
  assert.match(cssRule('.board-row'), /box-sizing:border-box/, 'shared row box model is border-box')
  assert.doesNotMatch(commit, /height:26px/, 'the old 26px content-box mismatch is gone')
})

test('narrow and wide commit boxes share one composer with every action visible', () => {
  const start = client.indexOf('const composer = E(')
  const end = client.indexOf('// Folding hides the FILE LIST only.', start)
  assert.ok(start >= 0 && end > start, 'the single composer must stay sliceable')
  const composer = client.slice(start, end)
  assert.match(composer, /className: 'board-commit-box'/, 'the narrow sidebar keeps the full commit box')
  assert.match(composer, /event\.isComposing === true/, 'IME composition Enter must not submit')
  assert.match(composer, /event\.metaKey \|\| event\.ctrlKey/, 'the composer submits on Ctrl/Cmd + Enter')
  assert.match(composer, /commitLabel/, 'the commit button carries the pending count label')
  for (const key of ['changes.amend', 'changes.stageAll', 'changes.commitAndPush']) {
    assert.match(composer, new RegExp("t\\('" + key.replace('.', '\\.') + "'\\)"), key + ' stays visible in every width')
  }
  assert.doesNotMatch(composer, /compactMore|commit-more|board-commit-compact-extra/, 'no secondary action folds behind a toggle')
  assert.match(cssRule('.board-root'), /min-width:0/, 'the panel follows its host without overflowing')
  assert.match(cssRule('.board-commit-actions'), /flex-wrap:wrap/, 'narrow action rows wrap instead of clipping the rightmost button')
  assert.match(client, /\.board-root-narrow \.board-commit-actions\{gap:5px\}/, 'narrow commit actions tighten spacing before wrapping')
  assert.doesNotMatch(client, /board-commit-more-toggle|board-commit-compact-extra/, 'the folded compact composer is gone')
})

test('three-column threshold and flexible widths protect the commit graph', () => {
  assert.match(client, /const COLUMNS_MIN_WIDTH = 880/, 'three columns require at least 880px')
  assert.match(client, /const [\s\S]{0,500}size\.width >= COLUMNS_MIN_WIDTH/, 'columns switch reads the raised threshold')
  assert.match(client, /const PANE_MAIN_MIN_W = 360/, 'the middle pane reserves a 360px floor')
  assert.match(cssRule('.board-pane-tree'), /flex:0 1 auto/, 'the tree column can shrink')
  assert.match(cssRule('.board-pane-tree'), /min-width:140px/)
  assert.match(cssRule('.board-pane-changes'), /flex:0 1 auto/, 'the changes column can shrink')
  assert.match(cssRule('.board-pane-changes'), /min-width:200px/)
  assert.match(cssRule('.board-body-columns>.board-pane-main'), /min-width:360px/, 'the graph keeps at least 360px in columns mode without forcing nested sidebar panes to 360px')
  assert.match(cssRule('.board-pane-changes-stack'), /max-height:70%/, 'vertical changes pane defaults to 70% height below history')
  assert.match(client, /'stack:changes': \{ ratio: 0\.70 \}/, 'stack default matches the 70% stylesheet height')
  assert.match(client, /'compact:changes': \{ ratio: 0\.70 \}/, 'compact default matches the 70% stylesheet height')
})

test('rail icons are not clipped and active/view states stay distinct', () => {
  const row = cssRule('.board-rail-row')
  assert.match(row, /overflow:visible/, 'horizontal rail no longer clips the rightmost icon')
  assert.doesNotMatch(row, /overflow:hidden/, 'the clipping overflow rule is gone')
  const active = cssRule('.board-rail-btn.board-rail-btn-active')
  assert.match(active, /color:var\(--dsw-alias-brand-primary\)/, 'active rail button draws its icon in the primary colour')
  assert.match(active, /box-shadow:inset/, 'active rail button carries a primary indicator/border')
  assert.match(cssRule('.board-rail-sep'), /background:var\(--dsw-alias-border-l2\)/)
  assert.match(cssRule('.board-rail-sep-x'), /background:var\(--dsw-alias-border-l2\)/)
  assert.match(client, /className: vertical \? 'board-rail-sep' : 'board-rail-sep-x'/, 'the rail renders a separator between button groups')
  assert.match(client, /RAIL_VIEW_IDS\.indexOf\(action\.id\) >= 0/, 'the separator boundary follows the view-action set')
})

test('stage controls stay discoverable and group heads show hierarchy', () => {
  const mini = cssRule('.board-mini')
  assert.match(mini, /opacity:\.35/, 'unselected row actions stay quietly visible')
  assert.match(mini, /width:20px/, 'mini action hit area is 20px wide')
  assert.match(mini, /height:20px/, 'mini action hit area is 20px tall')
  assert.match(client, /\.board-row:hover \.board-mini,\.board-row:focus-within \.board-mini,\.board-row-selected \.board-mini\{opacity:1\}/,
    'hover, focus and selected rows reveal the actions')
  assert.match(client, /className: 'board-group-head board-group-head-' \+ row\.group/, 'group heads carry their semantic class')
  assert.match(client, /className: 'board-group-dot board-group-dot-' \+ row\.group/, 'group heads carry a semantic marker')
  assert.match(cssRule('.board-group-dot-staged'), /var\(--dsw-alias-state-success-primary\)/, 'staged group marker is green')
  assert.match(client, /const commitLabel = staged\.length > 0 \? t\('changes\.commit'\) \+ ' \(' \+ staged\.length \+ '\)' : t\('changes\.commit'\)/,
    'commit button carries the pending staged count')
})

test('worktrees live inside the normal layouts (combined 70/30 branch+worktree pane), not a drawer', () => {
  const columnsBody = client.slice(client.indexOf("} else if (columns) {"), client.indexOf("} else {\n        body = E('div', { className: 'board-body board-body-stack'"))
  assert.match(columnsBody, /leftSidebarOpen = treeOpen \|\| worktreeActive/, 'columns hosts branches and worktrees in one shared left sidebar')
  assert.match(client, /combinedBranchWorktreePane/, 'narrow chromes combine branches and worktrees in one view without wasting space')
  assert.match(client, /const worktreesPane = E\(WorktreesPane, \{/, 'one worktree element feeds every layout')
  assert.doesNotMatch(client, /worktreesOverlay|board-wt-drawer|board-wt-back|closeWorktrees/, 'the floating drawer, its back button and Escape hook are gone')
  assert.match(client, /setView\('history'\)\s*setSplitTab\('history'\)/, 'picking a worktree repository returns every chrome to history')
})

test('plain click only selects while double-click opens diff (matching history)', () => {
  const start = client.indexOf('const handleRowClick = useCallback((event, item, group) => {')
  const end = client.indexOf('/* Rubber-band selection now comes from', start)
  assert.ok(start >= 0 && end > start, 'the change-row click handler must stay sliceable')
  const handler = client.slice(start, end)
  assert.doesNotMatch(handler, /stableOnDiff/, 'single-click never opens the diff pane')
  assert.match(client, /onDoubleClick: \(\) => props\.onDblClick\(item, props\.group\)/, 'double-click opens the diff')
})

test('inline discard is spaced away and warns with the error colour on hover', () => {
  assert.match(client, /className: 'board-mini board-mini-discard'/, 'the discard button has its own hook class')
  assert.match(cssRule('.board-mini-discard'), /margin-left:4px/, 'discard is spaced away from stage/unstage')
  assert.match(cssRule('.board-mini.board-mini-discard:hover'), /var\(--dsw-alias-state-error-primary\)/,
    'discard hover warns in the error colour')
})

test('long topbar branch names stay on one truncated line', () => {
  const branch = cssRule('.board-select-branch')
  assert.match(branch, /white-space:nowrap/, 'branch pill never wraps')
  assert.doesNotMatch(branch, /white-space:normal/, 'the multi-line rule is gone')
  assert.doesNotMatch(client, /\.board-select-branch \.board-repo-name\{[^}]*white-space:normal/, 'branch names never wrap')
  const name = cssRule('.board-select-branch .board-repo-name')
  assert.match(name, /overflow:hidden/)
  assert.match(name, /text-overflow:ellipsis/, 'branch names ellipsize')
  const topbarStart = client.indexOf('const repoTopBar = E')
  const topbar = client.slice(topbarStart, client.indexOf('const allTopBar = E', topbarStart))
  assert.match(topbar, /title: branches\.branch/, 'the full branch name stays in the tooltip')
  assert.match(topbar, /title: branches\.branch \}, branches\.branch\)/, 'the label also carries the full-name tooltip')
})

test('client stylesheet defines every selector exactly once', () => {
  const start = client.indexOf('const CSS = [')
  const end = client.indexOf('].concat(LANE_TRACE_RULES).join', start)
  assert.ok(start >= 0 && end > start, 'the client stylesheet must stay sliceable')
  const splitTopLevel = (selector) => {
    const out = []
    let depth = 0
    let current = ''
    for (const character of selector) {
      if (character === '(' || character === '[') depth += 1
      if (character === ')' || character === ']') depth -= 1
      if (character === ',' && depth === 0) { out.push(current.trim()); current = '' } else current += character
    }
    if (current.trim() !== '') out.push(current.trim())
    return out
  }
  const seen = new Set()
  const duplicates = []
  let count = 0
  for (const line of client.slice(start, end).split('\n')) {
    const match = /^\s*'(.*)',$/.exec(line)
    if (match === null) continue
    const rule = match[1]
    const brace = rule.indexOf('{')
    if (brace < 0 || !rule.endsWith('}')) continue
    const selector = rule.slice(0, brace)
    if (selector.startsWith('@')) continue
    for (const single of splitTopLevel(selector)) {
      count += 1
      if (seen.has(single)) duplicates.push(single)
      else seen.add(single)
    }
  }
  assert.ok(count >= 650, 'expected the full stylesheet, saw ' + count + ' selectors')
  assert.deepEqual(duplicates, [], 'duplicate CSS selectors must stay merged into one rule')
})

test('host filesystem work uses async fs.promises and avoids blocking Sync calls', () => {
  const blocking = /\b(?:readFileSync|writeFileSync|existsSync|mkdirSync|lstatSync|statSync|readdirSync|unlinkSync|rmSync|renameSync|realpathSync|appendFileSync|mkdtempSync|copyFileSync|openSync|closeSync|chmodSync|readlinkSync)\b/
  for (const name of hostFiles) {
    const source = read(name)
    assert.doesNotMatch(source, blocking, name + ' still blocks the host event loop with a synchronous fs call')
  }
  const fsUsers = [
    'src/host/write.js', 'src/host/undo.js', 'src/host/conflict.js', 'src/host/repos.js', 'src/host/git.js',
    'src/host/fs-util.js', 'src/host/config.js', 'src/host/shadow-git.js',
    'src/host/rollback/capture.js', 'src/host/rollback/query.js',
    'src/host/rollback/restore.js', 'src/host/rollback/store.js',
  ]
  for (const name of fsUsers) {
    assert.match(read(name), /from 'node:fs\/promises'/, name + ' imports the promise-based fs API')
  }
})

test('background polling pauses while hidden and guards against overlapping requests', () => {
  assert.equal((client.match(/setInterval\(/g) || []).length, 4, 'the four polling timers stay accounted for')
  assert.match(client, /const timer = setInterval\(\(\) => \{\s+if \(typeof document !== 'undefined' && document\.hidden === true\) return\s+setNow\(Date\.now\(\)\)/,
    'the load-trace clock pauses while hidden')
  assert.match(client, /const poll = async \(\) => \{\s+if \(typeof document !== 'undefined' && document\.hidden === true\) return\s+if \(inFlight\) return/,
    'the diagnostics poll pauses while hidden and stays single-flight')
  assert.match(client, /const timer = setInterval\(\(\) => \{\s+if \(typeof document !== 'undefined' && document\.hidden === true\) return\s+if \(inFlight === true\) return\s+inFlight = true/,
    'the panel auto-refresh pauses while hidden and stays single-flight')
  assert.match(client, /const tickPoll = \(\) => \{\s+if \(typeof document !== 'undefined' && document\.hidden === true\) return\s+if \(inFlight === true\) return\s+inFlight = true\s+void load\(\)\.finally\(\(\) => \{ inFlight = false \}\)/,
    'the composer pill poll pauses while hidden and stays single-flight')
})

test('README keeps namespace upgrade notes in the install section and links GitHub source install', () => {
  const zh = read('README.md')
  const en = read('README_EN.md')
  for (const [name, text, features, install, upgrade, marker] of [
    ['README.md', zh, '## 特色功能', '## 安装', '### 升级说明', '0.1.0 起不再兼容'],
    ['README_EN.md', en, '## Highlights', '## Install', '### Upgrade notes', 'Starting with 0.1.0'],
  ]) {
    const featuresAt = text.indexOf(features)
    const installAt = text.indexOf(install)
    const upgradeAt = text.indexOf(upgrade)
    const markerAt = text.indexOf(marker)
    assert.ok(featuresAt >= 0 && installAt > featuresAt && upgradeAt > installAt, name + ': upgrade notes live inside the install section')
    assert.ok(markerAt > upgradeAt, name + ': the 0.1.0 namespace notice moved out of the intro')
    const installSection = text.slice(installAt, upgradeAt)
    assert.match(installSection, /git clone https:\/\/github\.com\/GoldenFaucet\/dsh-git-board\.git/, name + ': install section provides git clone command')
    assert.doesNotMatch(installSection, /npm install dsh-git-board/, name + ': install section does not advertise unpublished npm install')
  }
})

test('non-Git workspace offers Git init button and AllRepos offers safe .git-only removal', () => {
  assert.ok(WRITE_METHODS.has('repoInit'), 'repoInit is registered in WRITE_METHODS')
  assert.ok(WRITE_METHODS.has('repoRemoveGit'), 'repoRemoveGit is registered in WRITE_METHODS')
  assert.match(client, /'data-action': 'init-git-repo'/, 'standalone header exposes Create Git repository button')
  assert.match(client, /'data-action': 'composer-init-git'/, 'composer status exposes Create Git repository button for non-Git workspaces')
  assert.match(client, /if \(initGitEnabled !== true \|\| typeof cwd !== 'string' \|\| cwd === ''\) return null/,
    'composer init button is gated by composerInitGit setting (off by default)')
  assert.match(client, /'data-card-remove-git': repo\.path/, 'AllRepos cards expose Remove Git repository button')
  assert.match(client, /dialog\.kind === 'removeGit'/, 'removing Git repository opens a confirmation dialog')
  assert.match(client, /request\('repoRemoveGit', \{ cwd: cwd \|\| repo\.path, repoRoot: repo\.path, confirm: true \}\)/,
    'removing Git repository sends confirm: true to repoRemoveGit')
})

test('checkpoint inventory items keep their height inside the capped scroll list', () => {
  // The list is a capped flex column scroller, so its children would otherwise
  // shrink to fit the 240px max-height and clip their name/path/meta lines.
  const list = cssRule('.board-cp-inventory-list')
  assert.match(list, /flex-direction:column/, 'inventory list stacks items vertically')
  assert.match(list, /max-height:\d+px/, 'inventory list caps its height')
  assert.match(list, /overflow-y:auto/, 'inventory list scrolls instead of clipping')
  const item = cssRule('.board-cp-inventory-item')
  assert.match(item, /flex:0 0 auto/, 'inventory items must not shrink inside the scroll list')
})

test('clear-all confirmation stacks the storage row instead of crushing its label', () => {
  // The confirm bar is wider than the row's control column; keeping the row
  // horizontal squeezes the title and stats into a one-character-wide column.
  assert.match(client, /const clearAllConfirming = cpConfirm !== null && cpConfirm\.kind === 'all'/,
    'storage row computes clear-all confirm state once')
  assert.match(client, /'board-settings-row' \+ \(clearAllConfirming === true \? ' board-settings-row-stack' : ''\)/,
    'storage row stacks while the clear-all confirmation is open')
  assert.match(client, /\? E\('div', \{ className: 'board-cp-setting-confirm', role: 'alert' \}/,
    'clear-all confirmation still renders inside the storage row')
  assert.ok(client.includes('.board-cp-setting-confirm{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0;max-width:100%;box-sizing:border-box;'),
    'confirm bar has a shrinkable box inside its container')
})

test('settings checkpoint cleanup exposes per-workspace and per-session inventory UI hooks and ZH/EN i18n keys', () => {
  for (const needle of [
    "request('rollbackInventory', {})",
    "'data-cp-row': 'inventory'",
    "'data-cp-inventory-kind': 'repo'",
    "'data-cp-inventory-kind': 'session'",
    "clearCheckpointSnapshots({ mode: 'repo', cwd: cwd })",
    "clearCheckpointSnapshots({ mode: 'session', sessionId: sessionId })",
  ]) {
    assert.ok(client.includes(needle), 'missing checkpoint inventory UI hook: ' + needle)
  }
  const zhStart = client.indexOf('const ZH = {')
  const enStart = client.indexOf('const EN = {')
  assert.ok(zhStart >= 0 && enStart > zhStart, 'ZH and EN dictionaries exist in client')
  const zhBlock = client.slice(zhStart, enStart)
  const enEnd = client.indexOf('\n    }', enStart)
  assert.ok(enEnd > enStart, 'EN dictionary closing brace found')
  const enBlock = client.slice(enStart, enEnd)
  const keys = [
    'settings.checkpoints.byTarget',
    'settings.checkpoints.byTargetDesc',
    'settings.checkpoints.tabWorkspaces',
    'settings.checkpoints.tabSessions',
    'settings.checkpoints.inventoryLoading',
    'settings.checkpoints.inventoryEmptyWorkspaces',
    'settings.checkpoints.inventoryEmptySessions',
    'settings.checkpoints.sessionCountN',
    'settings.checkpoints.clearItem',
    'settings.checkpoints.clearRepoConfirm',
    'settings.checkpoints.clearSessionConfirm',
    'settings.checkpoints.confirmItem',
    'settings.checkpoints.unknownWorkspace',
  ]
  for (const key of keys) {
    assert.ok(zhBlock.includes("'" + key + "':"), 'missing ZH i18n key: ' + key)
    assert.ok(enBlock.includes("'" + key + "':"), 'missing EN i18n key: ' + key)
  }
})
