#!/bin/sh
# Generates the optional staging HTTP basic-auth include. Fails closed when auth is required but not configured.
set -eu
AUTH_INC=/tmp/staging-auth.conf
HTPASSWD=/tmp/staging.htpasswd

if [ -n "${STAGING_BASIC_AUTH_HTPASSWD:-}" ]; then
  printf '%s\n' "$STAGING_BASIC_AUTH_HTPASSWD" > "$HTPASSWD"
  chmod 0600 "$HTPASSWD"
  printf 'auth_basic "Trueman Logistics staging";\nauth_basic_user_file %s;\n' "$HTPASSWD" > "$AUTH_INC"
elif [ "${STAGING_BASIC_AUTH_REQUIRED:-true}" = "true" ]; then
  echo "STAGING_BASIC_AUTH_HTPASSWD is required (set STAGING_BASIC_AUTH_REQUIRED=false only for local verification)." >&2
  exit 1
else
  printf 'auth_basic off;\n' > "$AUTH_INC"
fi
