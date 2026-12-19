# v0 spike results (M0)

Results of the M0 spikes from the v0 plan, run on 2026-12-10 with Claude Code 2.1.341 and Bun 1.3.14. Each one is marked **Verified** (observed in a run) or **Open**.

## (a) Bash allow and deny rules in `claude -p`: Verified, they are not enforced here

`claude -p --permission-mode acceptEdits --settings <file>` with an allow rule for `git status` and deny rules for `git log *` and `git commit *` was asked to run `git status`, `git log`, `date` and `git rev-list`, and then to write a file.

- **All four commands ran**, including the denied `git log` and the unlisted `date`. The file write ran too. `permission_denials` was empty.
- This was the same with and without `--permission-prompts none`, and with and without `--setting-sources project,local`.
- **Every session reported `"sandbox_enabled": true`.** Adding `"sandbox": {"enabled": false}` to `--settings` did not change that, and all commands still ran. No local managed settings exist (`/Library/Application Support/ClaudeCode` is absent). The source is **Open**: possibly the organization's remote managed settings, since the org also pushes a plugin marketplace.

**What this means for the design:** the stage runs can't rely on permission rules to keep Claude from committing, pushing or running arbitrary commands. Containment is Claude Code's sandbox, and the daemon has to check the results itself:
- After Development and Testing, the daemon compares `HEAD` with the commit it recorded before the run. If Claude committed, the daemon keeps the changes and makes its own commits from them (a soft reset to the recorded commit, then the normal commit).
- The Testing gate stays a command the daemon runs itself, outside the sandbox. It runs when the plan's test plan wants the project's test command; when it says `Test command: skip`, the cards' own checks in the Testing report are the test.
- **Open:** whether the sandbox blocks `git push` and `gh` (its warning says it hides SSH and AWS credentials by default). Test this before M6.

**Changed since, seen on 2026-12-17 with Claude Code 2.1.351:** permission rules are enforced now, with the sandbox still on. In 8 real Development runs, every command needing an approval was refused (`This command requires approval`) and listed in the result's `permission_denials`. `npm --version`, `npm install` and `nvm use` were refused, while `node --version` ran. Factory reads that list (see "Commands a run isn't allowed" in `FEATURES.md`). The daemon's own checks above stay, as this depends on the version. **Open:** whether the sandbox's network rules let `npm install` reach the registry once it's allowed.

## (b) Prompt on stdin: Verified

`claude -p … < prompt.md` read the whole prompt from stdin in every run. The run script feeds the prompt this way.

## (c) `--json-schema`: Verified

With `--tools ""` and `--json-schema '<schema>'`, the model called a `StructuredOutput` tool. The final `result` event carries the parsed object in **`structured_output`**, and `result` holds the same JSON as text. Work creation reads `structured_output`, then validates it with zod for the checks a schema can't express.

With `--tools Read` (one Haiku run) it also returned `structured_output`, after reading a file in its working folder. A read outside that folder was denied and listed in `permission_denials`. The learn step relies on both.

## (d) `--setting-sources project,local`: Open

The test was meant to show that your user allow rule `Bash(git rev-list *)` is dropped. Under the forced sandbox every command runs anyway, so these runs couldn't show it. The flag stays in the run script; it is documented to load only the listed sources.

## (e) OpenTUI suspend/resume around `tmux attach`: Verified

`packages/tui/scratch/attach-spike.ts` (git-ignored) suspends the renderer, runs `env -u TMUX tmux -L factory-spike attach`, then resumes. Run in your own terminal, the TUI came back intact after detaching.

Detaching took `Ctrl-b Ctrl-b d`, not `Ctrl-b d`, because the spike ran inside your own tmux: the first `Ctrl-b` goes to the outer tmux. cards-automate solves the same problem in `automate.tmux.conf` with a no-prefix `C-Escape` binding.

**What this means for the design:** factory's run panes only show output (`claude -p` takes no typing), so `agent/tmux.conf` sets no prefix at all and binds plain keys with `bind -n`: `q`, `Escape` and `C-c` detach. Binding `C-c` this way also means it can't interrupt the run by accident. The status line says so, as cards-automate's does.

## (f) The fork under Bun: Verified

`src/clickup/api.ts` from the fork loads under Bun and exports its functions. Without the `CLICKUP_*` env vars it throws a `ZodError` at import, because `config.ts` parses the environment then. M1 removes that side effect.

## Also seen

- The spike runs' stderr warned that an org plugin marketplace couldn't be installed. The session continued.
- `--restricted` (in `claude --help`) removes command-running tools, ignores user/project/local settings files and limits file tools to the working directories. It may suit Planning and work creation, which only read. **Open:** try it in M4.
- Cost per spike run with Haiku was under $0.01.
