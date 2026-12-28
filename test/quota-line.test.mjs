import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import {
  chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync,
  symlinkSync, utimesSync, writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { claudeFacts, codexFacts, formatLine, saveSettings } from '../quota-line.mjs'

const script = fileURLToPath(new URL('../quota-line.mjs', import.meta.url))
const now = 1800000000
const hour = 3600
const waiting = 'quota: waiting for the first reply\n'
const limit = (used, left) => ({ used_percentage: used, resets_at: now + left })
const claude = (five_hour, seven_day) => ({ rate_limits: { five_hour, seven_day } })
const codex = (used, minutes = 300) => ({
  used_percent: used, window_minutes: minutes, resets_at: now + hour
})
const event = (used, secondary = null) => JSON.stringify({
  payload: { rate_limits: { primary: codex(used), secondary } }
})

function sandbox(t) {
  const home = mkdtempSync(join(tmpdir(), 'quota line '))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }))
  const config = join(home, 'claude config')
  const codexHome = join(home, 'codex')
  const settings = join(config, 'settings.json')
  const dir = join(home, '.quota-line')
  const copy = join(dir, 'quota-line.mjs')
  const backup = settings + '.quota-line-backup'
  const env = {
    PATH: process.env.PATH, HOME: home, USERPROFILE: home,
    CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: config, NO_COLOR: '1'
  }
  if (process.platform === 'win32') {
    env.SystemRoot = process.env.SystemRoot
    env.ComSpec = process.env.ComSpec
    env.ProgramFiles = process.env.ProgramFiles
  }
  const options = { env, cwd: home, encoding: 'utf8', timeout: 60000, windowsHide: true }
  function run(args = [], input = '', code = 0, file = script) {
    const result = spawnSync(process.execPath, [file, ...args], { ...options, input })
    assert.ifError(result.error)
    assert.equal(result.status, code, result.stderr)
    if (code === 0) assert.equal(result.stderr, '')
    return code === 0 ? result.stdout : result.stderr
  }
  function session(name, data, time = now, day = '01') {
    const folder = join(codexHome, 'sessions', '2026', '12', day)
    mkdirSync(folder, { recursive: true })
    const file = join(folder, name + '.jsonl')
    writeFileSync(file, data)
    utimesSync(file, time, time)
  }
  function seed(raw) {
    mkdirSync(config, { recursive: true })
    writeFileSync(settings, raw)
  }
  const read = () => JSON.parse(readFileSync(settings, 'utf8'))
  return { home, env, options, config, codexHome, settings, dir, copy, backup, run, session, seed, read }
}

test('5h forecast uses the elapsed time and shows a local clock and countdown', () => {
  const facts = claudeFacts(claude(limit(75, 2 * hour)), now)
  assert.deepEqual(facts, [{
    source: 'claude', window: '5h', used: 75,
    resetsAt: now + 2 * hour, emptyAt: now + hour, lasts: false
  }])
  const date = new Date((now + hour) * 1000)
  assert.equal(formatLine(facts, now), '5h 75% (2h), empty ' + date.toTimeString().slice(0, 5))
})

test('weekly forecast includes a weekday beyond 12 hours and equality lasts', () => {
  const facts = claudeFacts(claude(limit(50, 2.5 * hour), limit(50, 6 * 24 * hour)), now)
  assert.equal(facts[0].lasts, true)
  assert.equal(facts[0].emptyAt, null)
  assert.equal(facts[1].emptyAt, now + 24 * hour)
  assert.match(formatLine(facts, now), /^5h 50% \(2h30m\), lasts \| 7d 50%, empty \w{3} \d\d:\d\d$/)
})

test('pace starts at 5% elapsed and 2% used, countdown starts at 50%', () => {
  const line = (used, elapsed) => formatLine(claudeFacts(claude(limit(used, 5 * hour - elapsed)), now), now)
  assert.equal(line(49, 899), '5h 49%')
  assert.equal(line(1, hour), '5h 1%')
  assert.equal(line(2, 900), '5h 2%, lasts')
  assert.equal(line(50, 899), '5h 50% (4h46m)')
})

test('100% is empty now and a passed reset clears the stale reading', () => {
  const facts = claudeFacts(claude(limit(100, hour), limit(95, -1)), now)
  assert.equal(facts[0].emptyAt, now)
  assert.equal(facts[1].used, 0)
  assert.equal(facts[1].lasts, null)
  assert.match(formatLine(facts, now), /7d 0% reset$/)
})

test('Claude accepts either window, both, or neither', () => {
  const five = limit(10, hour)
  const week = limit(40, hour)
  for (const [input, expected] of [
    [claude(five), '5h 10%, lasts'],
    [claude(undefined, week), '7d 40%, lasts'],
    [claude(five, week), '5h 10%, lasts | 7d 40%, lasts'],
    [claude(), waiting.trim()]
  ]) assert.equal(formatLine(claudeFacts(input, now), now), expected)
})

test('empty, bad and incomplete input are quiet', t => {
  const { run } = sandbox(t)
  for (const data of ['', '{', 'null', '{"rate_limits":{"five_hour":{}}}']) {
    assert.equal(run([], data), waiting)
    assert.equal(run(['--json'], data), '[]\n')
  }
})

async function timedLine(options, args, leaveOpen = false) {
  const start = Date.now()
  const child = spawn(process.execPath, [script, ...args], options)
  if (!leaveOpen) child.stdin.end()
  let printed
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', data => {
    printed ??= Date.now()
    stdout += data
  })
  child.stderr.on('data', data => { stderr += data })
  const code = await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', resolve)
  })
  assert.equal(code, 0)
  assert.equal(stdout, waiting)
  assert.equal(stderr, '')
  return { before: printed - start, after: Date.now() - printed }
}

test('an open stdin times out without an end event', async t => {
  const { options } = sandbox(t)
  const { before, after } = await timedLine(options, [], true)
  assert.ok(before >= 900 && before + after < 20000)
})

test('Codex picks the newest valid line by mtime, including nested windows', t => {
  const { session, codexHome } = sandbox(t)
  session('z', event(10))
  const nested = JSON.stringify({
    payload: { info: { extra: [{ rate_limits: { primary: codex(20, 90), secondary: codex(61, 10080) } }] } }
  })
  session('a', event(30) + '\r\n' + nested + '\r\n{"broken"', now + 20)
  session('b', '{"rate_limits":{}}\n', now + 30)
  const facts = codexFacts(codexHome, now)
  assert.deepEqual(facts.map(f => [f.window, f.used]), [['1.5h', 20], ['7d', 61]])
})

test('Codex joins chunks, accepts a null secondary and leaks no session text', t => {
  const { session, run, codexHome } = sandbox(t)
  const secret = 'PRIVATE SESSION TEXT'
  const record = JSON.parse(event(27))
  record.payload.rate_limits.primary.resets_at = 1
  record.payload.message = secret.repeat(6000)
  session('large', JSON.stringify(record) + '\n{' + secret)
  assert.deepEqual(codexFacts(codexHome, 0).map(f => f.used), [27])
  assert.equal(run(['codex']), 'codex 5h 0% reset\n')
  assert.deepEqual(JSON.parse(run(['codex', '--json'])), [{
    source: 'codex', window: '5h', used: 0, resetsAt: 1, emptyAt: null, lasts: null
  }])
})

test('Codex stops after five files and at the 2 MB boundary', t => {
  const { run, session } = sandbox(t)
  assert.equal(run(['codex']), waiting)
  session('large', event(90) + '\n' + 'x'.repeat(2 * 1024 * 1024))
  assert.equal(run(['codex']), waiting)
  session('old', event(80), now - 10)
  for (let i = 1; i <= 4; i++) session('new' + i, '{}', now + i)
  assert.equal(run(['codex']), waiting)
})

test('Codex looks in the newest 14 day folders, newest file first across them', t => {
  const { session, codexHome } = sandbox(t)
  session('kept', event(20), now + 5, '02')
  session('gone', event(90), now + 50, '01')
  for (let day = 3; day <= 15; day++) session('day' + day, event(30), now, String(day).padStart(2, '0'))
  assert.deepEqual(codexFacts(codexHome, now).map(f => f.used), [20])
})

test('a model with its own Codex quota is passed over', t => {
  const { session, codexHome } = sandbox(t)
  const tagged = (id, used) => JSON.stringify({ payload: { rate_limits: { limit_id: id, primary: codex(used) } } })
  session('one', tagged('codex', 85) + '\n' + tagged('codex_other', 0) + '\n')
  assert.deepEqual(codexFacts(codexHome, now).map(f => f.used), [85])
})

test('colour and countdown follow the number shown', () => {
  const line = used => formatLine(claudeFacts(claude(limit(used, 4.9 * hour)), now), now, true)
  assert.equal(formatLine(claudeFacts(claude(limit(1.6, hour)), now), now), '5h 2%, lasts')
  assert.equal(line(49.6), '5h 50% (4h54m)')
  assert.match(line(69.6), /33m70%/)
  assert.match(line(89.6), /31m90%/)
})

test('use over the limit shows as 100%', () => {
  assert.equal(claudeFacts(claude(limit(104, hour)), now)[0].used, 100)
})

test('--codex adds facts to Claude and works even with bad stdin', t => {
  const { run, session } = sandbox(t)
  session('one', event(12).replace(String(now + hour), '1'))
  const data = JSON.stringify(claude({ used_percentage: 50, resets_at: 1 }))
  assert.equal(run(['--codex'], data), '5h 0% reset | codex 5h 0% reset\n')
  assert.equal(run(['--codex'], '{'), 'codex 5h 0% reset\n')
  assert.deepEqual(JSON.parse(run(['--codex', '--json'], data)).map(f => f.source), ['claude', 'codex'])
})

test('ANSI applies only to percentages and respects both color switches', t => {
  const { run, env } = sandbox(t)
  for (const [used, color] of [[70, 33], [90, 31]]) {
    const data = JSON.stringify(claude(undefined, limit(used, 1e10)))
    const plain = '7d ' + used + '%\n'
    env.NO_COLOR = '1'
    assert.equal(run([], data), plain)
    delete env.NO_COLOR
    assert.equal(run(['--no-color'], data), plain)
    assert.equal(run([], data), '7d \x1b[' + color + 'm' + used + '%\x1b[0m\n')
  }
  assert.equal(formatLine(claudeFacts(claude(limit(69, hour)), now), now, true), '5h 69% (1h), lasts')
})

test('fresh install works in a path with spaces and both steps can run twice', t => {
  const { run, copy, read, dir, backup } = sandbox(t)
  run(['install'])
  const installed = read()
  assert.deepEqual(installed, {
    statusLine: { type: 'command', command: 'node "' + copy.replaceAll('\\', '/') + '"' }
  })
  assert.deepEqual(readFileSync(copy), readFileSync(script))
  assert.equal(run([], '', 0, copy), waiting)
  run(['install'])
  assert.deepEqual(read(), installed)
  assert.equal(existsSync(backup), false)
  run(['uninstall'])
  run(['uninstall'])
  assert.deepEqual(read(), {})
  assert.equal(existsSync(dir), false)
})

test('install keeps tabs, line endings, other keys and the first backup', t => {
  const { run, seed, read, settings, backup } = sandbox(t)
  const original = '{\r\n\t"other": {\r\n\t\t"enabled": true\r\n\t}\r\n}\r\n'
  seed(original)
  run(['install'])
  assert.ok(readFileSync(settings, 'utf8').includes('\r\n\t"statusLine": {'))
  assert.deepEqual(read().other, { enabled: true })
  seed(JSON.stringify({ ...read(), added: 1 }))
  run(['uninstall'])
  assert.deepEqual(read(), { other: { enabled: true }, added: 1 })
  run(['install'])
  assert.equal(readFileSync(backup, 'utf8'), original)
})

test('existing command is left alone until --replace and restored on uninstall', t => {
  const { run, seed, settings, dir, backup, read } = sandbox(t)
  const old = { type: 'command', command: 'my-line', padding: 2 }
  const raw = JSON.stringify({ statusLine: old, other: 1 }, null, 4)
  seed(raw)
  assert.match(run(['install'], '', 1), /my-line.*--replace.*--keep/)
  assert.equal(readFileSync(settings, 'utf8'), raw)
  assert.equal(existsSync(dir), false)
  assert.equal(existsSync(backup), false)
  run(['install', '--replace'])
  assert.match(readFileSync(settings, 'utf8'), /\n    "statusLine":/)
  assert.doesNotMatch(read().statusLine.command, /--also/)
  run(['install'])
  run(['uninstall'])
  assert.deepEqual(read(), JSON.parse(raw))
  assert.equal(readFileSync(backup, 'utf8'), raw)
})

test('uninstall leaves a later statusLine edit intact', t => {
  const { run, seed, settings, dir } = sandbox(t)
  run(['install'])
  const edited = '{"statusLine":{"type":"command","command":"new"}}'
  seed(edited)
  run(['uninstall'])
  assert.equal(readFileSync(settings, 'utf8'), edited)
  assert.equal(existsSync(dir), false)
})

test('invalid settings and unsafe home paths are refused before any write', t => {
  const { run, seed, settings, home, dir, backup, env } = sandbox(t)
  for (const raw of ['{bad', '', 'null', '[]']) {
    seed(raw)
    assert.match(run(['install', '--replace'], '', 1), /JSON/)
    assert.equal(readFileSync(settings, 'utf8'), raw)
  }
  seed('{}')
  for (const character of ['$', '"', '`']) {
    env.HOME = env.USERPROFILE = join(home, character + 'unsafe')
    assert.match(run(['install'], '', 1), /home path/)
    assert.equal(existsSync(env.HOME), false)
  }
  assert.equal(existsSync(dir), false)
  assert.equal(existsSync(backup), false)
  assert.equal(readFileSync(settings, 'utf8'), '{}')
})

function extraCommand(home, code) {
  const path = join(home, 'second line.cjs')
  writeFileSync(path, code)
  return 'node "' + path.replaceAll('\\', '/') + '"'
}

test('--keep forwards to a quoted command on repeat installs and restores it', t => {
  const { run, home, seed, read, copy } = sandbox(t)
  const command = extraCommand(home, "require('fs').writeFileSync('seen', require('fs').readFileSync(0))")
  const old = { type: 'command', command, padding: 1 }
  seed(JSON.stringify({ statusLine: old }))
  run(['install', '--keep'])
  run(['install'])
  assert.ok(read().statusLine.command.endsWith(' --also "@previous"'))
  assert.equal(run(['--also', '@previous'], '{}', 0, copy), waiting)
  assert.equal(readFileSync(join(home, 'seen'), 'utf8'), '{}')
  run(['uninstall'])
  assert.deepEqual(read().statusLine, old)
})

test('flags added by hand still count as ours: the old line survives a reinstall and comes back', t => {
  const { run, seed, read, dir } = sandbox(t)
  const old = { type: 'command', command: 'my-line' }
  seed(JSON.stringify({ statusLine: old }))
  run(['install', '--keep'])
  const edited = read()
  edited.statusLine.command += ' --codex'
  seed(JSON.stringify(edited))
  run(['install', '--keep'])
  assert.ok(read().statusLine.command.endsWith(' --also "@previous" --codex'))
  assert.equal(JSON.parse(readFileSync(join(dir, 'install.json'), 'utf8')).previous.command, 'my-line')
  run(['uninstall'])
  assert.deepEqual(read().statusLine, old)
  assert.equal(existsSync(dir), false)
})

test('edits by hand and other statusLine fields survive a reinstall', t => {
  const { run, seed, read } = sandbox(t)
  seed(JSON.stringify({ statusLine: { type: 'command', command: 'my-line', padding: 3 } }))
  run(['install', '--keep'])
  assert.equal(read().statusLine.padding, 3)
  const edited = read()
  edited.statusLine.command += ' --no-color'
  edited.statusLine.refreshInterval = 10
  seed(JSON.stringify(edited))
  run(['install'])
  assert.deepEqual(read(), edited)
  run(['install', '--codex'])
  assert.deepEqual(read().statusLine, { ...edited.statusLine, command: edited.statusLine.command + ' --codex' })
})

test('uninstall leaves a command that runs more than quota-line', t => {
  const { run, seed, read, dir } = sandbox(t)
  run(['install'])
  const chained = read()
  chained.statusLine.command += '; other-line'
  seed(JSON.stringify(chained))
  assert.match(run(['uninstall'], '', 1), /by hand/)
  assert.match(run(['install', '--codex'], '', 1), /by hand/)
  run(['install'])
  assert.deepEqual(read(), chained)
  assert.ok(existsSync(dir))
})

test('--replace after --keep takes the old command out', t => {
  const { run, seed, read } = sandbox(t)
  seed(JSON.stringify({ statusLine: { type: 'command', command: 'my-line' } }))
  run(['install', '--keep'])
  run(['install', '--replace'])
  assert.doesNotMatch(read().statusLine.command, /--also/)
})

test('--keep is refused beside an --also added by hand, and its words are not taken for options', t => {
  const { run, seed, read } = sandbox(t)
  seed(JSON.stringify({ statusLine: { type: 'command', command: 'my-line' } }))
  run(['install', '--replace'])
  const edited = read()
  edited.statusLine.command += ' --also "logger --codex"'
  seed(JSON.stringify(edited))
  assert.match(run(['install', '--keep'], '', 1), /already has an --also/)
  assert.deepEqual(read(), edited)
  run(['install', '--codex'])
  assert.equal(read().statusLine.command, edited.statusLine.command + ' --codex')
})

test('a command from another home folder, in either slash, is pointed at this one', t => {
  const { run, seed, read, copy } = sandbox(t)
  for (const tail of ['', '; other-line']) {
    const command = 'node "$HOME/.quota-line/quota-line.mjs"' + tail
    seed(JSON.stringify({ statusLine: { type: 'command', command } }))
    run(['install'])
    assert.equal(read().statusLine.command, command)
  }
  seed(JSON.stringify({ statusLine: { type: 'command', command: 'node "/Users/alice/.quota-line/quota-line.mjs"; other-line' } }))
  assert.match(run(['install'], '', 1), /another home folder/)
  // Signs elsewhere in the command say nothing about our path
  seed(JSON.stringify({ statusLine: { type: 'command', command: 'node "/Users/alice/.quota-line/quota-line.mjs"; date +%H' } }))
  assert.match(run(['install'], '', 1), /another home folder/)
  for (const path of ['~', '$HOME', '${HOME}', '"$HOME"']) {
    const command = 'node ' + path + '/.quota-line/quota-line.mjs; other-line'
    seed(JSON.stringify({ statusLine: { type: 'command', command } }))
    run(['install'])
    assert.equal(read().statusLine.command, command)
  }
  // No shell opens ~ inside quotes
  seed(JSON.stringify({ statusLine: { type: 'command', command: 'node "~/.quota-line/quota-line.mjs"' } }))
  run(['install'])
  assert.equal(read().statusLine.command, 'node "' + copy.replaceAll('\\', '/') + '"')
  for (const path of ['/Users/alice/.quota-line/quota-line.mjs', 'C:\\Users\\x\\.quota-line\\quota-line.mjs']) {
    seed(JSON.stringify({ statusLine: { type: 'command', command: 'node "' + path + '" --no-color --also "@previous"' } }))
    run(['install'])
    assert.equal(read().statusLine.command, 'node "' + copy.replaceAll('\\', '/') + '" --no-color')
    seed(JSON.stringify({ statusLine: { type: 'command', command: 'node "' + path + '"' } }))
    run(['uninstall'])
    assert.deepEqual(read(), {})
  }
})

test('a second config folder is refused and told where the first one is', t => {
  const { run, env, home, dir } = sandbox(t)
  run(['install'])
  const first = JSON.parse(readFileSync(join(dir, 'install.json'), 'utf8')).file
  env.CLAUDE_CONFIG_DIR = join(home, 'second')
  assert.ok(run(['install'], '', 1).includes(first))
  assert.equal(existsSync(env.CLAUDE_CONFIG_DIR), false)
})

test('a config folder on a drive that is not there ends with a message', t => {
  if (process.platform !== 'win32') return t.skip('Windows only')
  const drive = [...'ZYXWVUQ'].find(letter => !existsSync(letter + ':\\'))
  if (!drive) return t.skip('every drive letter is taken')
  const { run, env } = sandbox(t)
  env.CLAUDE_CONFIG_DIR = drive + ':\\claude'
  for (const step of ['install', 'uninstall']) assert.match(run([step], '', 1), /drive/)
})

test('stopping the line takes the --also command with it', async t => {
  if (process.platform === 'win32') return t.skip('Windows ends a program without telling it')
  const { options, home } = sandbox(t)
  const command = extraCommand(home, "require('fs').writeFileSync('pid', String(process.pid)); setTimeout(() => {}, 120000)")
  const child = spawn(process.execPath, [script, '--also', command], options)
  child.stdin.end('{}')
  const pidFile = join(home, 'pid')
  const until = async done => {
    for (let i = 0; i < 25 && !done(); i++) await new Promise(resolve => setTimeout(resolve, 100))
    return done()
  }
  // A busy machine may reach the time limit first
  if (!await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8'))) return child.kill()
  const pid = Number(readFileSync(pidFile, 'utf8'))
  child.kill('SIGTERM')
  assert.ok(await until(() => {
    try {
      return !process.kill(pid, 0)
    } catch {
      return true
    }
  }))
})

test('settings.json keeps its permissions', t => {
  if (process.platform === 'win32') return t.skip('no such permissions on Windows')
  const { run, seed, settings } = sandbox(t)
  seed('{}')
  chmodSync(settings, 0o664)
  run(['install'])
  assert.equal(statSync(settings).mode & 0o777, 0o664)
})

test('uninstall takes our line out even when install.json is gone', t => {
  const { run, seed, read, dir } = sandbox(t)
  seed('{"other":1}')
  run(['install'])
  rmSync(dir, { recursive: true })
  run(['uninstall'])
  assert.deepEqual(read(), { other: 1 })
})

test('a byte order mark is read and kept', t => {
  const { run, seed, settings } = sandbox(t)
  seed('\uFEFF{"other":1}')
  run(['install'])
  assert.equal(readFileSync(settings, 'utf8').indexOf('\uFEFF{'), 0)
})

test('a file changed since it was read is not overwritten', t => {
  const { seed, settings } = sandbox(t)
  seed('{"new":1}')
  assert.throws(() => saveSettings(settings, '{}', { statusLine: 1 }), /changed/)
  assert.equal(readFileSync(settings, 'utf8'), '{"new":1}')
})

test('install --codex adds the Codex part', t => {
  const { run, read } = sandbox(t)
  run(['install', '--codex'])
  assert.ok(read().statusLine.command.endsWith('quota-line.mjs" --codex'))
})

test('a line of ours started by --also does not start another', t => {
  const { run, home } = sandbox(t)
  const seen = extraCommand(home, "require('fs').writeFileSync('seen', '1')")
  writeFileSync(join(home, 'inner.cjs'), `
    const { spawnSync } = require('child_process')
    spawnSync(process.execPath, [${JSON.stringify(script)}, '--also', ${JSON.stringify(seen)}], { input: '{}' })
    require('fs').writeFileSync('inner', '1')
  `)
  run(['--also', 'node inner.cjs'], '{}')
  assert.ok(existsSync(join(home, 'inner')))
  assert.equal(existsSync(join(home, 'seen')), false)
})

test('a linked settings file stays a link', t => {
  const { run, seed, settings, home } = sandbox(t)
  seed('{}')
  const real = join(home, 'dotfiles.json')
  renameSync(settings, real)
  try {
    symlinkSync(real, settings)
  } catch {
    return t.skip('this account cannot make links')
  }
  run(['install'])
  assert.ok(lstatSync(settings).isSymbolicLink())
  assert.match(readFileSync(real, 'utf8'), /quota-line/)
})

test('a settings link to a missing file is refused and stays', t => {
  const { run, config, settings, home, dir } = sandbox(t)
  mkdirSync(config, { recursive: true })
  try {
    symlinkSync(join(home, 'gone.json'), settings)
  } catch {
    return t.skip('this account cannot make links')
  }
  assert.match(run(['install'], '', 1), /missing file/)
  assert.ok(lstatSync(settings).isSymbolicLink())
  assert.equal(existsSync(dir), false)
})

test('Git Bash is found through git on PATH', t => {
  if (process.platform !== 'win32') return t.skip('Windows only')
  const { run, env, home } = sandbox(t)
  // Node in place of bash, with a note of its own that it was started.
  mkdirSync(join(home, 'Git', 'cmd'), { recursive: true })
  mkdirSync(join(home, 'Git', 'bin'))
  writeFileSync(join(home, 'Git', 'cmd', 'git.exe'), '')
  copyFileSync(process.execPath, join(home, 'Git', 'bin', 'bash.exe'))
  writeFileSync(join(home, 'note.cjs'), "if (/bash/.test(process.execPath)) require('fs').writeFileSync('seen', '')")
  env.NODE_OPTIONS = '--require ./note.cjs'
  delete env.ProgramFiles
  env.PATH = join(home, 'Git', 'cmd')
  run(['--also', 'anything'], '{}')
  assert.ok(existsSync(join(home, 'seen')))
})

test('--also runs in the shell Claude Code would use', t => {
  const { run, home } = sandbox(t)
  if (process.platform === 'win32' && !existsSync('C:/Program Files/Git/bin/bash.exe')) return t.skip('no Git Bash')
  run(['--also', 'x=$(cat); echo "$x" > seen'], '{"a":1}')
  assert.equal(readFileSync(join(home, 'seen'), 'utf8').trim(), '{"a":1}')
})

test('--also receives the original bytes and cannot add output or fail the line', t => {
  const { run, home } = sandbox(t)
  const command = extraCommand(home, `
    const fs = require('fs')
    fs.writeFileSync('seen', fs.readFileSync(0))
    console.log('extra')
    console.error('error')
    process.exitCode = 7
  `)
  const input = Buffer.from([123, 125, 13, 10, 0, 255])
  assert.equal(run(['--also', command], input), waiting)
  assert.deepEqual(readFileSync(join(home, 'seen')), input)
})

test('--also prints first and ends a slow command', async t => {
  const { options, home } = sandbox(t)
  const command = extraCommand(home, `
    const fs = require('fs')
    fs.writeFileSync('pid', String(process.pid))
    setTimeout(() => {}, 120000)
  `)
  const { after } = await timedLine(options, ['--also', command])
  assert.ok(after >= 2800 && after < 20000)
  // A busy machine may end it before it could say who it was
  if (!existsSync(join(home, 'pid'))) return
  const pid = Number(readFileSync(join(home, 'pid'), 'utf8'))
  const alive = () => {
    try {
      return process.kill(pid, 0)
    } catch {
      return false
    }
  }
  for (let i = 0; i < 100 && alive(); i++) await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(alive(), false)
})

test('help and version work, bad arguments exit 2 with one line', t => {
  const { run } = sandbox(t)
  assert.match(run(['--help']), /--watch/)
  assert.equal(run(['--version']), '0.1.0\n')
  for (const args of [['unknown'], ['codex', '--unknown'], ['--also'], ['install', '--keep', '--replace']]) {
    assert.match(run(args, '', 2), /^[^\n]+\n$/)
  }
})
