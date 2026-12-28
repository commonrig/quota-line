#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process'
import {
  chmodSync, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync,
  readSync, readdirSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync,
  writeFileSync
} from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const self = fileURLToPath(import.meta.url)
const BOM = '\uFEFF'
const waiting = 'quota: waiting for the first reply'
const nowSeconds = () => Math.floor(Date.now() / 1000)

function windowName(minutes) {
  if (minutes % 1440 === 0) return `${minutes / 1440}d`
  return `${Number((minutes / 60).toFixed(2))}h`
}

function reading(source, minutes, used, resetsAt, now) {
  if (!Number.isSafeInteger(minutes) || minutes <= 0 || !Number.isFinite(used) ||
      used < 0 || !Number.isFinite(resetsAt) ||
      !Number.isFinite(new Date(resetsAt * 1000).getTime())) return null

  used = Math.min(used, 100)
  const window = windowName(minutes)
  const fact = { source, window, used, resetsAt, emptyAt: null, lasts: null }
  if (resetsAt <= now) return { ...fact, used: 0 }

  const length = minutes * 60
  const elapsed = now - (resetsAt - length)
  if (elapsed < length * 0.05 || Math.round(used) < 2) return fact

  const emptyAt = now + (100 - used) * elapsed / used
  fact.lasts = emptyAt >= resetsAt
  if (!fact.lasts) fact.emptyAt = Math.round(emptyAt)
  return fact
}

export function claudeFacts(input, now = nowSeconds()) {
  const limits = input?.rate_limits
  return [['five_hour', 300], ['seven_day', 10080]].map(([key, minutes]) => {
    const value = limits?.[key]
    return reading('claude', minutes, value?.used_percentage, value?.resets_at, now)
  }).filter(Boolean)
}

function codexLine(line, now) {
  let event
  try {
    event = JSON.parse(line)
  } catch {
    return
  }
  const stack = [event?.payload]
  while (stack.length) {
    const item = stack.pop()
    if (!item || typeof item !== 'object') continue
    const limits = item.rate_limits
    // A model with a quota of its own logs it under another id. The plan's is 'codex', or none in older versions.
    if (limits && (limits.limit_id ?? 'codex') === 'codex') {
      const facts = [limits.primary, limits.secondary].map(value =>
        reading('codex', value?.window_minutes, value?.used_percent, value?.resets_at, now)
      ).filter(Boolean)
      if (facts.length) return facts
    }
    for (const child of Object.values(item)) {
      if (child && typeof child === 'object') stack.push(child)
    }
  }
}

function readTail(file, now) {
  const fd = openSync(file, 'r')
  try {
    const size = fstatSync(fd).size
    const data = Buffer.allocUnsafe(Math.min(size, 2 * 1024 * 1024))
    const start = size - data.length
    let right = data.length
    let end = right
    while (end > 0) {
      const offset = Math.max(0, end - 64 * 1024)
      const count = end - offset
      if (readSync(fd, data, offset, count, start + offset) !== count) return
      // Decode only whole lines, even when a chunk splits a UTF-8 character.
      for (let i = end - 1; i >= offset; i--) {
        if (data[i] !== 10) continue
        if (right > i + 1) {
          const facts = codexLine(data.toString('utf8', i + 1, right), now)
          if (facts) return facts
        }
        right = i
      }
      end = offset
    }
    if (start === 0 && right > 0) return codexLine(data.toString('utf8', 0, right), now)
  } finally {
    closeSync(fd)
  }
}

function list(folder) {
  try {
    return readdirSync(folder, { withFileTypes: true })
  } catch {
    return []
  }
}

// Sessions sit in year/month/day folders. Years of them would slow each refresh, so read the newest 14 days only.
function dayFolders(root) {
  const days = []
  const walk = (folder, depth) => {
    const names = list(folder).filter(entry => entry.isDirectory() && /^\d+$/.test(entry.name))
      .map(entry => entry.name).sort().reverse()
    for (const name of names) {
      if (days.length === 14) return
      if (depth === 3) days.push(join(folder, name))
      else walk(join(folder, name), depth + 1)
    }
  }
  walk(root, 1)
  return days
}

export function codexFacts(home, now = nowSeconds()) {
  const files = []
  for (const folder of dayFolders(join(home, 'sessions'))) {
    for (const entry of list(folder)) {
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue
      const path = join(folder, entry.name)
      try {
        files.push({ path, time: statSync(path).mtimeMs })
      } catch {}
    }
  }
  files.sort((a, b) => b.time - a.time).splice(5)
  for (const file of files) {
    try {
      const facts = readTail(file.path, now)
      if (facts) return facts
    } catch {}
  }
  return []
}

function when(time, now) {
  const date = new Date(time * 1000)
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
  const day = time - now <= 12 * 3600 ? '' : days[date.getDay()] + ' '
  const pad = n => String(n).padStart(2, '0')
  return day + pad(date.getHours()) + ':' + pad(date.getMinutes())
}

function countdown(seconds) {
  const minutes = Math.ceil(seconds / 60)
  const hours = Math.floor(minutes / 60)
  return (hours ? hours + 'h' : '') + (minutes % 60 ? minutes % 60 + 'm' : '')
}

export function formatLine(facts, now = nowSeconds(), color = false) {
  return facts.map(({ source, window, used, resetsAt, emptyAt, lasts }) => {
    const shown = Math.round(used)
    let percent = shown + '%'
    if (color && shown >= 70) {
      percent = (shown >= 90 ? '\x1b[31m' : '\x1b[33m') + percent + '\x1b[0m'
    }
    let part = (source === 'codex' ? 'codex ' : '') + window + ' ' + percent
    if (resetsAt <= now) return part + ' reset'
    if (window === '5h' && shown >= 50) part += ' (' + countdown(resetsAt - now) + ')'
    if (lasts) return part + ', lasts'
    if (emptyAt !== null) return part + ', empty ' + when(emptyAt, now)
    return part
  }).join(' | ') || waiting
}

function atomicWrite(file, data) {
  const temp = file + '.' + process.pid + '.tmp'
  try {
    writeFileSync(temp, data, { flag: 'wx', mode: 0o600 })
    if (existsSync(file)) chmodSync(temp, statSync(file).mode & 0o777)
    renameSync(temp, file)
  } catch (error) {
    if (error.code !== 'EEXIST' && existsSync(temp)) unlinkSync(temp)
    throw error
  }
}

export function saveSettings(file, raw, settings) {
  // Claude Code may have saved a setting since we read the file.
  if ((existsSync(file) ? readFileSync(file, 'utf8') : null) !== raw) throw new Error('changed')
  raw ??= ''
  const indent = raw.match(/\n([ \t]+)"/)?.[1] ?? (raw && !raw.includes('\n') ? '' : '  ')
  const eol = raw.includes('\r\n') ? '\r\n' : '\n'
  const text = JSON.stringify(settings, null, indent).replaceAll('\n', eol)
  atomicWrite(file, (raw.startsWith(BOM) ? BOM : '') + text + (!raw || raw.endsWith('\n') ? eol : ''))
}

// Through every link on the way, so the same folder always reads the same, whether or not the file is there yet.
function realFile(file) {
  let there = file
  while (!existsSync(there)) {
    // A drive that isn't there
    if (dirname(there) === there) return
    there = dirname(there)
  }
  return join(realpathSync(there), relative(there, file))
}

// Our copy and its options, nothing chained on.
const OURS_ALONE = /^node "([^"]*[\\/]\.quota-line[\\/]quota-line\.mjs)"((?: --codex| --json| --no-color| --also "[^"]*")*)$/

function configure(action, flags) {
  const home = homedir()
  const dir = join(home, '.quota-line')
  const script = join(dir, 'quota-line.mjs')
  const stateFile = join(dir, 'install.json')
  const named = resolve(process.env.CLAUDE_CONFIG_DIR || join(home, '.claude'), 'settings.json')
  if (!existsSync(named) && lstatSync(named, { throwIfNoEntry: false })) {
    return 'settings.json is a link to a missing file. Create that file or remove the link first.'
  }
  const file = realFile(named)
  if (!file) return 'Cannot reach ' + named + '. Is its drive connected?'
  const raw = existsSync(file) ? readFileSync(file, 'utf8') : null
  let settings
  try {
    settings = JSON.parse(raw?.replace(BOM, '') ?? '{}')
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error()
  } catch {
    return 'Invalid settings.json. Expected a JSON object.'
  }

  const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : null
  if (state && state.file !== file) {
    return 'quota-line is already set up in ' + state.file + '. To move it, first run uninstall with the CLAUDE_CONFIG_DIR of that setup.'
  }
  const current = settings.statusLine
  // Any command that runs our copy is ours, edits by hand included.
  const ours = typeof current?.command === 'string' &&
    current.command.replaceAll('\\', '/').includes('.quota-line/quota-line.mjs')
  const [, path, options] = ours ? current.command.match(OURS_ALONE) ?? [] : [, '', '']
  if (action === 'uninstall') {
    if (ours) {
      if (options === undefined) {
        return 'Your statusLine command was changed by hand. Take quota-line out of it first.'
      }
      if (state && 'previous' in state) settings.statusLine = state.previous
      else delete settings.statusLine
      saveSettings(file, raw, settings)
    }
    if (existsSync(script)) unlinkSync(script)
    if (state) unlinkSync(stateFile)
    // Leave any files the user added.
    if (existsSync(dir) && !readdirSync(dir).length) rmdirSync(dir)
    return
  }

  if (/["$`\r\n]/.test(home)) return 'Unsafe home path. Remove double quotes, dollar signs and backticks.'
  if (current != null && !ours && !flags.has('--replace') && !flags.has('--keep')) {
    return 'Found statusLine ' + JSON.stringify(current) + '. Use --replace or --keep.'
  }

  const previous = ours ? state?.previous : current
  const keep = flags.has('--keep') && previous != null
  if (keep && (typeof previous.command !== 'string' || !previous.command.trim())) {
    return 'Cannot keep a statusLine without a command. Use --replace.'
  }
  // The old command stays in install.json, so it needs no quoting inside this one.
  const also = ' --also "@previous"'
  const slashed = script.replaceAll('\\', '/')
  let command
  if (options === undefined) {
    if (flags.size) return 'Your statusLine command was changed by hand. Change its options by hand too.'
    const run = current.command.replaceAll('\\', '/')
    // This home in full, or as a shell opens it: $HOME, or ~ outside quotes.
    if (!run.includes(slashed) && !/(\$HOME|\$\{HOME\}|\$(env:)?USERPROFILE|(^|\s)~)"?\/\.quota-line\//.test(run)) {
      return 'Your statusLine command names another home folder. Change the path by hand to ' + slashed
    }
    command = current.command
  } else {
    // An edit made by hand stays: only what this run asks for is added or taken off.
    let wanted = flags.has('--replace') || previous == null ? options.replace(also, '') : options
    if (keep && !wanted.includes(also)) {
      if (wanted.includes(' --also ')) return 'Your statusLine already has an --also command. Take it out by hand first.'
      wanted += also
    }
    if (flags.has('--codex') && !wanted.replace(/ --also "[^"]*"/, '').includes(' --codex')) wanted += ' --codex'
    // Settings copied from another machine name a home folder that isn't here. One written as $HOME fits both.
    command = 'node "' + (path.startsWith('$') ? path : slashed) + '"' + wanted
  }
  mkdirSync(dirname(file), { recursive: true })
  mkdirSync(dir, { recursive: true })
  const backup = file + '.quota-line-backup'
  if (raw !== null && !ours && !existsSync(backup)) {
    writeFileSync(backup, raw, { flag: 'wx', mode: 0o600 })
  }
  atomicWrite(script, readFileSync(self))
  atomicWrite(stateFile, JSON.stringify({ file, previous }))
  settings.statusLine = { ...(ours || keep ? current : {}), type: 'command', command }
  if (current?.command !== command) saveSettings(file, raw, settings)
}

function readInput() {
  return new Promise(resolve => {
    const chunks = []
    const input = process.stdin
    const timer = setTimeout(finish, 1000)
    function finish() {
      clearTimeout(timer)
      input.destroy()
      resolve(Buffer.concat(chunks))
    }
    input.on('data', chunk => chunks.push(chunk))
    input.once('error', finish)
    input.once('end', finish)
  })
}

// Claude Code runs a status line in Git Bash on Windows where it finds it, else in PowerShell. Do the same,
// or a line that worked there stops working here.
function shellFor(command) {
  if (process.platform !== 'win32') return ['/bin/sh', ['-c', command]]
  const gits = [process.env.ProgramFiles, process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs')]
    .filter(Boolean).map(folder => join(folder, 'Git'))
  // Git's cmd folder is on PATH wherever Git was put, bin beside it.
  for (const folder of (process.env.PATH ?? '').split(delimiter)) {
    if (folder && existsSync(join(folder, 'git.exe'))) gits.push(dirname(folder))
  }
  const bash = [process.env.CLAUDE_CODE_GIT_BASH_PATH, ...gits.map(git => join(git, 'bin', 'bash.exe'))]
    .find(path => path && existsSync(path))
  // taskkill can't see what Git Bash started, so its own timeout ends the command there.
  return bash ? [bash, ['-c', 'exec timeout -s KILL 3 bash -c "$QUOTA_LINE_ALSO"']]
    : ['powershell.exe', ['-NoProfile', '-Command', command]]
}

function runAlso(command, input) {
  if (command === '@previous') {
    const state = JSON.parse(readFileSync(join(dirname(self), 'install.json'), 'utf8'))
    command = state.previous.command
  }
  const windows = process.platform === 'win32'
  const [shell, args] = shellFor(command)
  const child = spawn(shell, args, {
    windowsHide: true, detached: !windows, stdio: ['pipe', 'ignore', 'ignore'],
    env: { ...process.env, QUOTA_LINE_INNER: '1', QUOTA_LINE_ALSO: command }
  })
  const end = () => {
    child.stdin.destroy()
    child.unref()
    try {
      if (windows) {
        // Waited for: Windows ends our children with us, a taskkill still at work included.
        spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
          windowsHide: true, stdio: 'ignore', timeout: 3000
        })
      } else {
        process.kill(-child.pid, 'SIGKILL')
      }
    } catch {}
  }
  // Git Bash ends the command itself at 3 seconds. Ours comes after, or it would end that timeout and not the command.
  const timer = setTimeout(end, /bash\.exe$/i.test(shell) ? 6000 : 3000)
  // Claude Code stops a line still running when the next update comes. Take the command along.
  const stop = () => {
    end()
    process.exit(0)
  }
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(signal, stop)
  child.once('error', () => clearTimeout(timer))
  child.once('exit', () => clearTimeout(timer))
  child.stdin.on('error', () => {})
  child.stdin.end(input)
}

async function status(action, flags, also) {
  const codexOnly = action === 'codex'
  let input = Buffer.alloc(0)
  let data
  if (!codexOnly) {
    try {
      input = await readInput()
      data = JSON.parse(input.toString('utf8'))
    } catch {}
  }
  function draw() {
    const now = nowSeconds()
    const facts = claudeFacts(data, now)
    if (codexOnly || flags.has('--codex')) {
      try {
        const home = process.env.CODEX_HOME || join(homedir(), '.codex')
        facts.push(...codexFacts(home, now))
      } catch {}
    }
    const color = !flags.has('--no-color') && process.env.NO_COLOR === undefined
    const text = flags.has('--json') ? JSON.stringify(facts) : formatLine(facts, now, color)
    if (flags.has('--watch') && !flags.has('--json')) process.stdout.write('\r\x1b[2K' + text)
    else console.log(text)
  }
  draw()
  if (flags.has('--watch')) setInterval(draw, 30000)
  // One of ours started by another of ours stops here, so no line can start itself for ever.
  if (also && !process.env.QUOTA_LINE_INNER) {
    try {
      runAlso(also, input)
    } catch {}
  }
}

const help = `quota-line [--codex] [--also "<command>"] [--json] [--no-color]
quota-line codex [--watch] [--json] [--no-color]
quota-line install [--replace | --keep] [--codex]
quota-line uninstall
quota-line --help | --version`

async function main(args) {
  const action = ['codex', 'install', 'uninstall'].includes(args[0]) ? args.shift() : ''
  const options = {
    '': ['--codex', '--json', '--no-color'],
    codex: ['--watch', '--json', '--no-color'],
    install: ['--replace', '--keep', '--codex'],
    uninstall: []
  }
  if (args.length === 1 && args[0] === '--help') return console.log(help)
  if (args.length === 1 && args[0] === '--version') return console.log('0.1.0')
  const flags = new Set()
  let also
  while (args.length) {
    const arg = args.shift()
    if (arg === '--also' && !action && !also && args[0]?.trim() && !args[0].startsWith('--')) {
      also = args.shift()
    } else if (options[action].includes(arg) && !(arg === '--keep' && flags.has('--replace')) && !(arg === '--replace' && flags.has('--keep'))) {
      flags.add(arg)
    } else {
      process.exitCode = 2
      return console.error('Invalid arguments. See quota-line --help.')
    }
  }
  if (action === 'install' || action === 'uninstall') {
    let error
    try {
      error = configure(action, flags)
    } catch (fault) {
      error = fault.message === 'changed' ? 'Settings changed meanwhile. Run it again.' : 'Could not ' + action + ' quota-line. Check the settings and home folders.'
    }
    if (error) {
      process.exitCode = 1
      console.error(error)
    } else {
      console.log(action === 'install' ? 'Installed quota-line.' : 'Removed quota-line.')
    }
    return
  }
  await status(action, flags, also)
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === self) {
  process.stdout.on('error', () => process.exit(0))
  main(process.argv.slice(2)).catch(() => console.log(waiting))
}
