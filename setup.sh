#!/bin/sh
# Entry point for a new machine or a new dev: installs what factory needs, sets up the repo, then the credentials.
# It hands over to packages/preflight/preflight.sh (same as `just preflight`); see that file for what it does.
#
#   sh setup.sh            asks before installing anything
#   sh setup.sh --yes      installs without asking
set -eu
exec sh "$(dirname "$0")/packages/preflight/preflight.sh" "$@"
