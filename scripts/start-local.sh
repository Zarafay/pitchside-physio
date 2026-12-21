#!/bin/zsh
set -euo pipefail
cd "${0:A:h:h}"
export DOCKER_HOST="unix://${HOME}/.colima/pitchside-local/docker.sock"
if ! docker info >/dev/null 2>&1; then
  colima start --profile pitchside-local --cpu 4 --memory 6 --disk 40 --activate=false
fi
if ! docker network inspect pitchside-local >/dev/null 2>&1; then
  docker network create --driver bridge --opt com.docker.network.bridge.host_binding_ipv4=127.0.0.1 pitchside-local >/dev/null
fi
if [[ "$(docker inspect -f '{{.State.Running}}' supabase_db_pitchside-local 2>/dev/null || true)" != "true" ]]; then
  node scripts/check-local-ports.mjs
fi
mkdir -p .local
npx supabase start --network-id pitchside-local > .local/supabase-start.log 2>&1
npm run db:setup
npm run db:migrate
PITCHSIDE_DB_CONTEXT=admin npx tsx scripts/setup-auth-email.ts
npm run db:runtime
npm run db:storage
npm run db:seed
npm run scanner:start
exec npm run dev
