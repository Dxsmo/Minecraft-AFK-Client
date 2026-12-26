#!/usr/bin/env bash
# Turns two-factor authentication off for one user who can no longer sign in.
# Usage: bash scripts/reset-2fa.sh <username>
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
docker compose exec -T backend node dist/auth/resetTwoFactor.js "${1:?Usage: bash scripts/reset-2fa.sh <username>}"
