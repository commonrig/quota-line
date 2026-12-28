# quota-line

See how much of your Claude Code or Codex plan you've used and when you might run out.

```text
5h 52% (1h50m), lasts | 7d 61%, empty Thu 14:00 | codex 7d 66%, lasts
```

![The line in five steps, from 12% used to 92% used and nearly empty. Sample readings.](docs/demo.gif)

## Claude Code

With Node 20 or later and git, run:

```sh
git clone --depth 1 https://github.com/commonrig/quota-line
node quota-line/quota-line.mjs install
```

Then restart Claude Code. You can delete the clone. quota-line is not on npm: a
package of this name there is not ours.

The installer copies one file to `~/.quota-line/quota-line.mjs` and sets
`statusLine` in `$CLAUDE_CONFIG_DIR/settings.json` (default `~/.claude/settings.json`).
It saves the old file once as `settings.json.quota-line-backup`.
If you already have a status line, run the install again with `--replace` to
switch or `--keep` to run the old command after each update. A kept command gets
three seconds and its output isn't shown. On Windows it runs in Git Bash, or in
PowerShell where Git Bash isn't found. Set `CLAUDE_CODE_GIT_BASH_PATH` if yours
is in an unusual place.

It can be set up in one Claude config folder at a time.

## Reading the line

- `5h` and `7d` show the share used in each window. From 50% on, the 5h part
  also shows time to reset. Yellow starts at 70%, red at 90%.
- `empty` gives the local time you'll run out at your average pace so far.
  A weekday appears for times over 12 hours away. `lasts` means you'll reach the reset.
- The forecast starts after 5% of the window and at least 2% use.
  `0% reset` means the last reading expired. Missing windows stay hidden.
  With no data, the line waits for a reply. API keys may never get plan data.

## Codex

Run `node "$HOME/.quota-line/quota-line.mjs" codex` in a terminal, or the same
file in your clone. Add `--watch` to refresh every 30 seconds. To include Codex
in Claude Code, use `install --codex`.

## Options and privacy

`--json` gives a list of readings with Unix times in seconds. A missing
forecast is `null`. Use `--no-color` or set `NO_COLOR` to turn off colour.
Use `--help` for all commands or `--version` for the version.

Quota-line reads Claude Code's JSON from stdin. For Codex it checks the last
2 MB of the five newest files from the last 14 days with sessions, under `$CODEX_HOME/sessions` (default
`~/.codex/sessions`). It saves no session data and sends nothing.
`--also "<command>"` passes the same input to a command you choose, ignores
its output and stops it after three seconds. A slower command won't finish.
Only use a command you trust.

## Optional CommonRig setup

Use the `statusLine` setting that `/commonrig:quota` prints, then run
`install --keep`. This runs that command through `--also`
to keep your [CommonRig](https://commonrig.com) quota page up to date.

## Uninstall

Run `node "$HOME/.quota-line/quota-line.mjs" uninstall`. It removes the local
copy and restores the old status line. If you've since set a different status line, it stays. If your
command runs something else beside quota-line, take that apart yourself first.

## Licence

[MIT](LICENSE)
