/** dsh-git-board host: row Config (rail switches + commit-message settings). */

/* Row Config = the plugin's only settings surface on dsh >= 0.2.2-rc.1: the host
   persists these values under the loader row id ('git-board', see cordis.patch.yml)
   and the browser reads them through ctx.configForms, so the Plugins-panel bundle
   card and the action rail read ONE document. The rail's edit is one switch per
   action (`railRefresh` … `railPush`); a missing field means "default" (the action
   is shown), which keeps an action added by a later version visible in an existing
   profile.
   `@deepseek-ai/schemastery` is resolved LAZILY: a static peer import would make
   the Loader silently skip the whole row when the package is not resolvable, so
   the failure degrades to an unvalidated Config instead. */
import { readFile, readdir, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SCHEMA_PACKAGE = '@deepseek-ai/schemastery'
/** Last import failure seen while walking fallback candidates (for the final warning). */
let lastImportError = null

/** A usable Schema constructor exposes object(); both ESM and CJS interop shapes are accepted. */
function schemaFromModule(mod) {
  const seen = new Set()
  const queue = [mod, mod && mod.default]
  while (queue.length > 0) {
    const candidate = queue.shift()
    if (candidate === null || candidate === undefined || seen.has(candidate)) continue
    if (typeof candidate !== 'object' && typeof candidate !== 'function') continue
    seen.add(candidate)
    if (typeof candidate.object === 'function') return candidate
    if (candidate.default !== undefined && candidate.default !== candidate) queue.push(candidate.default)
  }
  return null
}

/** Pick a concrete entry from a package.json `exports` value (string, array fallback, or conditions). */
function stringEntryFromExports(exportsField) {
  if (typeof exportsField === 'string') return exportsField
  if (Array.isArray(exportsField)) {
    for (const item of exportsField) {
      const hit = stringEntryFromExports(item)
      if (hit !== null) return hit
    }
    return null
  }
  if (exportsField === null || typeof exportsField !== 'object') return null
  const keys = Object.keys(exportsField)
  if (keys.some((key) => key.startsWith('.'))) {
    return Object.prototype.hasOwnProperty.call(exportsField, '.') ? stringEntryFromExports(exportsField['.']) : null
  }
  for (const condition of ['import', 'module', 'node', 'default', 'require']) {
    if (Object.prototype.hasOwnProperty.call(exportsField, condition)) {
      const hit = stringEntryFromExports(exportsField[condition])
      if (hit !== null) return hit
    }
  }
  return null
}

/** Candidate entry files for a package directory, preferring exports → module → main, then conventional files. */
async function packageEntryCandidates(pkgDir) {
  const candidates = []
  const push = (value) => {
    if (typeof value !== 'string' || value.trim() === '') return
    const resolved = path.resolve(pkgDir, value)
    if (!candidates.includes(resolved)) candidates.push(resolved)
  }
  let pkg = null
  try { pkg = JSON.parse(await readFile(path.join(pkgDir, 'package.json'), 'utf8')) } catch { pkg = null }
  if (pkg !== null && typeof pkg === 'object') {
    if (pkg.exports !== undefined) push(stringEntryFromExports(pkg.exports))
    push(pkg.module)
    push(pkg.main)
  }
  push('index.js')
  push('index.mjs')
  push('index.cjs')
  return candidates
}

/** Import the first existing entry of a package directory that yields a valid Schema. */
async function importSchemaFromPackageDir(pkgDir) {
  for (const entry of await packageEntryCandidates(pkgDir)) {
    let info = null
    try { info = await stat(entry) } catch { info = null }
    if (info === null || !info.isFile()) continue
    try {
      const mod = await import(pathToFileURL(entry).href)
      const schema = schemaFromModule(mod)
      if (schema !== null) return schema
    } catch (error) {
      lastImportError = error
    }
  }
  return null
}

/** Import one resolved entry; a package.json hit is expanded to its real entry file first. */
async function importSchemaEntry(entry) {
  if (typeof entry !== 'string' || entry === '') return null
  let target = entry
  if (target.startsWith('file:')) {
    try { target = fileURLToPath(target) } catch { return null }
  }
  let info = null
  try { info = await stat(target) } catch { info = null }
  if (info !== null && info.isDirectory()) return importSchemaFromPackageDir(target)
  if (path.basename(target) === 'package.json') return importSchemaFromPackageDir(path.dirname(target))
  if (info === null || !info.isFile()) return null
  try {
    const mod = await import(pathToFileURL(path.resolve(target)).href)
    return schemaFromModule(mod)
  } catch (error) {
    lastImportError = error
    return null
  }
}

/** Resolve the real package entry from one base directory (createRequire first, direct node_modules probe second). */
async function packageEntriesFromDir(dir) {
  const entries = []
  const push = (value) => {
    if (typeof value !== 'string' || value === '') return
    if (!entries.includes(value)) entries.push(value)
  }
  try {
    push(createRequire(path.join(dir, 'package.json')).resolve(SCHEMA_PACKAGE))
  } catch (error) {
    lastImportError = error
  }
  const pkgDir = path.join(dir, 'node_modules', '@deepseek-ai', 'schemastery')
  try {
    if ((await stat(path.join(pkgDir, 'package.json'))).isFile()) {
      for (const entry of await packageEntryCandidates(pkgDir)) push(entry)
    }
  } catch { /* no direct install under this base dir */ }
  return entries
}

/** Base directories worth probing: this module and 4 parents, the entry script and 4 parents, DSH profiles. */
async function collectCandidateDirs() {
  const dirs = []
  const seen = new Set()
  const add = (dir) => {
    if (typeof dir !== 'string' || dir.trim() === '') return
    let resolved
    try { resolved = path.resolve(dir) } catch { return }
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved
    if (seen.has(key)) return
    seen.add(key)
    dirs.push(resolved)
  }
  /* Deliberately no process.cwd() probe: a linked install must resolve its
     schema relative to the plugin/host entry, never relative to an arbitrary
     workspace the host happens to be launched in. */
  try {
    let current = path.dirname(fileURLToPath(import.meta.url))
    for (let level = 0; level <= 4; level += 1) {
      add(current)
      const parent = path.dirname(current)
      if (parent === current) break
      current = parent
    }
  } catch { /* import.meta.url is not a usable path */ }
  try {
    if (typeof process.argv[1] === 'string' && process.argv[1] !== '') {
      let current = path.dirname(path.resolve(process.argv[1]))
      for (let level = 0; level <= 4; level += 1) {
        add(current)
        const parent = path.dirname(current)
        if (parent === current) break
        current = parent
      }
    }
  } catch { /* argv[1] is not a usable path */ }
  const envHome = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : ''
  const dshHome = envHome !== '' ? envHome : path.join(os.homedir(), '.dsh')
  const profilesDir = path.join(dshHome, 'profiles')
  add(path.join(profilesDir, 'desktop'))
  try {
    for (const entry of await readdir(profilesDir, { withFileTypes: true })) {
      if (entry.isDirectory()) add(path.join(profilesDir, entry.name))
    }
  } catch { /* profiles dir missing or unreadable: skip */ }
  return dirs
}

/**
 * Resolve @deepseek-ai/schemastery without a static import: try the normal
 * module resolution first, then probe install bases (a `link:` mounted plugin
 * lives outside the host's node_modules tree) and import the real entry file.
 */
async function loadSchemastery() {
  let directError = null
  try {
    const schema = schemaFromModule(await import('@deepseek-ai/schemastery'))
    if (schema !== null) return schema
    directError = new Error('module did not export a Schema exposing object()')
  } catch (error) {
    directError = error
  }

  const tried = new Set()
  for (const dir of await collectCandidateDirs()) {
    for (const entry of await packageEntriesFromDir(dir)) {
      let key = entry
      if (!key.startsWith('file:')) {
        try { key = path.resolve(key) } catch { /* keep raw */ }
      }
      if (process.platform === 'win32') key = key.toLowerCase()
      if (tried.has(key)) continue
      tried.add(key)
      const schema = await importSchemaEntry(entry)
      if (schema !== null) return schema
    }
  }

  const reason = directError && directError.message ? directError.message : String(directError)
  console.warn('[dsh-git-board] @deepseek-ai/schemastery is not resolvable here; the row Config is passed through unvalidated: '
    + reason + (lastImportError && lastImportError.message ? ' | fallback: ' + lastImportError.message : ''))
  return null
}

const Schema = await loadSchemastery()

/** Rail action ids, in rail order. MUST mirror RAIL_SPECS in src/client.js. */
const RAIL_CONFIG_IDS = [
  'refresh', 'changes', 'tree', 'worktrees', 'float', 'split', 'fullscreen', 'newBranch', 'checkout', 'delete',
  'compare', 'diff', 'stash', 'tag', 'favorite', 'fetch', 'pull', 'push',
]

function railConfigSchema(schema) {
  const shape = {}
  for (const id of RAIL_CONFIG_IDS) {
    shape['rail' + id.charAt(0).toUpperCase() + id.slice(1)] = schema.boolean().default(true).volatile()
  }
  /* The action rail's order, comma-separated. Empty means the code order; the
     plugin validates, de-duplicates and backfills any action a later version
     adds, so an old document never hides a new button. */
  shape.railOrder = schema.string().default('').volatile()
  /* AI commit message (issue #6), the three settings the user asked for. Empty
     string means "follow whatever the session is using" / "no extra prompt", so
     an untouched profile behaves exactly like the feature's default. */
  shape.commitModel = schema.string().default('').volatile()
  shape.commitReasoning = schema.string().default('').volatile()
  shape.commitPrompt = schema.string().default('').volatile()
  /* Conversation-area view tab (issue #8): on by default, switchable off from
     the plugin settings card. false means "do not register the
     conversation.view seat at all" — the sidebar and dock seats are not
     affected; a missing field means the default (shown). */
  shape.conversationTab = schema.boolean().default(true).volatile()
  /* Immersive conversation seat (issue #8 round 3): on by default. false means
     the seat falls back to the pin-to-scrollport layout with a visible
     composer; a missing field means the default (on). NOTE: the field MUST be
     declared here — the Host rejects row-Config writes for paths the schema
     does not mark volatile ("Config field … is not volatile"), and the settings
     switch then rolls back silently. */
  shape.immersive = schema.boolean().default(true).volatile()
  /* Composer status pill (v0.19.0): the settings card's "输入框 Git 状态" switch
     and the pill itself read this field. v0.19.0-v0.19.6 shipped the switch and
     the reader WITHOUT this declaration, so the Host rejected every write with
     `Config field "composerStatus" is not volatile` — the card rolled the switch
     back and said "设置没写进去". Any new row-Config field the client writes MUST
     be declared (and volatile) here, or the write is refused before it lands. */
  shape.composerStatus = schema.boolean().default(true).volatile()
  /* Non-Git composer init button: OFF by default so non-Git conversations stay
     clean in the input bar; users who want a quick git-init trigger there can
     enable it in settings. */
  shape.composerInitGit = schema.boolean().default(false).volatile()
  /* Inline diff preview (issue #22): ON by default so the panel's own diff
     pane — with its split / wrap switches — stays reachable even when
     dsh-better-sidebar or the native preview seat is installed. OFF hands the
     preview back to those external tabs, exactly the pre-0.23 behaviour. */
  shape.inlineDiff = schema.boolean().default(true).volatile()
  /* Diff placement (issue #28): ONE row now says WHERE a diff opens, instead of
     the on/off switch that could only express "panel" vs "somewhere external".
     'inline' keeps the panel pane (default, the shipped behaviour), 'sidebar'
     aims at the right dock, 'dock' at the bottom workbench. inlineDiff stays
     declared so documents written by 0.23–0.35 still load; diffPlacementOf()
     migrates a stored false to 'sidebar'. */
  shape.diffPlacement = schema.string().default('inline').volatile()
  /* History date column format (issue #26): 'relative' is the shipped default so
     an existing document keeps the old labels, 'absolute' shows the timestamp.
     A string row — declare it volatile() or the Host refuses the settings-card
     write (see the composerStatus note above). */
  shape.dateFormat = schema.string().default('relative').volatile()
  return schema.object(shape)
}

export const Config = Schema === null ? undefined : railConfigSchema(Schema)
