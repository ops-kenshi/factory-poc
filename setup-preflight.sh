#!/usr/bin/env bash
# setup-preflight.sh: adds the @factory/preflight package (its src/ is already written).
# Run with: bash setup-preflight.sh
set -euo pipefail
cd "$(dirname "$0")/packages/preflight"

# 1. Create the package. bun init asks which template to use: pick "Blank".
#    src/index.ts already exists, so it becomes the entry and no index.ts is written.
bun init

# 2. Name it like the other packages.
bun pm pkg set name=@factory/preflight version=0.1.0 type=module
bun pm pkg set --json private=true 'exports={".":"./src/index.ts"}'

# 3. Link the workspace packages it uses.
bun add '@factory/clickup@workspace:*' '@factory/daemon@workspace:*'
