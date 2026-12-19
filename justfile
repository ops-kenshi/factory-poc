# https://just.systems

default:
    @just --list

# Install what factory needs, set up the repo, then check the credentials (on a fresh Mac: sh packages/preflight/preflight.sh)
preflight *args:
    sh packages/preflight/preflight.sh {{args}}

# Rename the factory command (~/.local/bin/<name>); --force allows a name another command already uses
set-alias name *args:
    bun packages/preflight/src/set-alias.ts "{{name}}" {{args}}

# Open the TUI (starts the daemon if it isn't running)
tui:
    bun run tui

# Run the daemon in the foreground
daemon:
    bun run daemon

# Typecheck every package, the task-click-up fork included
typecheck:
    bun run typecheck

# Run the bun tests of every package
test:
    bun test

# Take everyone but you (the ClickUp token's owner) off the watchers of every card in one list; a dry run unless --yes
unwatch list *args:
    bun packages/clickup/src/watchers.ts "{{list}}" {{args}}

# Rebase the fork's `factory` branch on jh-peralta's main, push it to your fork, stage the new submodule pointer (commit it after)
update-clickup:
    git -C packages/clickup/vendor/task-click-up fetch upstream
    git -C packages/clickup/vendor/task-click-up rebase upstream/main factory
    git -C packages/clickup/vendor/task-click-up push --force-with-lease origin factory
    bun install
    git add packages/clickup/vendor/task-click-up
