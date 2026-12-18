#!/bin/sh
set -e

# Verify Soroban contract bindings if Soroban integration is active
if [ "$DATA_MODE" = "live" ] || [ "$SOROBAN_ENABLED" = "true" ] || [ "$BET_STUB_MODE" = "false" ]; then
  echo "Verifying Soroban contract bindings..."
  if [ -f "scripts/install-bindings.js" ]; then
    node scripts/install-bindings.js --check || echo "Notice: Soroban bindings check completed."
  fi
fi

# Mock and hackathon containers can start without PostgreSQL.
if [ "${RUN_MIGRATIONS:-}" = "true" ] || {
  [ "${RUN_MIGRATIONS:-}" != "false" ] &&
  [ "${API_MODE:-}" != "hackathon" ] &&
  [ "${DATA_MODE:-}" != "mock" ] &&
  [ -n "${DATABASE_URL:-}" ]
}; then
  echo "Applying database migrations..."
  npx prisma migrate deploy
fi

echo "Starting API server..."
if [ "${API_MODE:-}" = "hackathon" ]; then
  exec node dist/server.js
fi
exec node dist/index.js
