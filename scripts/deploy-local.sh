#!/bin/bash
# Install a freshly built cli-proxy-api binary and re-bootstrap its launchd
# agent. This is the ONLY supported way to replace ~/.local/bin/cli-proxy-api.
#
# Why the bootout: launchd pins a code requirement to the adhoc-signed binary
# it first loaded. Overwriting the file changes the cdhash and every later
# launch is SIGKILLed with OS_REASON_CODESIGNING (seen 2026-08-22).
#
#   scripts/deploy-local.sh ~/cli-proxy-api/build/cli-proxy-api-<tag>
set -euo pipefail
BUILD="${1:?usage: scripts/deploy-local.sh <built-binary>}"
LABEL=com.refermate.cliproxyapi
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
TARGET="$HOME/.local/bin/cli-proxy-api"
PREV="$TARGET.prev"
DOMAIN="gui/$(id -u)"
LSOF=${CLI_PROXY_API_LSOF:-/usr/sbin/lsof}
HAD_PREVIOUS=0
SIGN_ERR=$(mktemp /tmp/codex-cliproxy-sign.XXXXXX)
cleanup() { rm -f "$PREV" "$SIGN_ERR"; }
trap cleanup EXIT

[ -x "$BUILD" ] || { echo "not executable: $BUILD" >&2; exit 1; }
"$BUILD" --help >/dev/null 2>&1 || { echo "build does not run: $BUILD" >&2; exit 1; }

rm -f "$PREV"
if [ -f "$TARGET" ]; then
  cp -p "$TARGET" "$PREV"
  HAD_PREVIOUS=1
fi
cp -p "$BUILD" "$TARGET"

# Sign with a real identity so launchd pins Team ID + identifier instead of the
# content hash. Needs one interactive "Always Allow" on the keychain key the
# first time it runs from a Terminal. Falls back to adhoc (bootout still
# handles it) if signing is unavailable, e.g. from a non-GUI session.
SIGN_ID="${CLI_PROXY_API_SIGN_ID:-Apple Development: THIANPHAT SUMSUNG WILLIAMS (9GUPKV397A)}"
if codesign --force --sign "$SIGN_ID" --identifier com.refermate.cliproxyapi \
     --timestamp=none "$TARGET" 2>"$SIGN_ERR"; then
  echo "signed as $(codesign -dv "$TARGET" 2>&1 | awk -F= '/^TeamIdentifier/{print $2}')"
else
  echo "warning: identity signing failed ($(tr -d '\n' <"$SIGN_ERR")); staying adhoc" >&2
fi

reload() {
  launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
  sleep 1
  launchctl bootstrap "$DOMAIN" "$PLIST"
  launchctl kickstart -k "$DOMAIN/$LABEL" 2>/dev/null || true
}
launchd_pid() {
  launchctl list 2>/dev/null | awk -v label="$LABEL" '$3==label && $1 ~ /^[0-9]+$/ {print $1; exit}'
}
listener_pid() {
  "$LSOF" -nP -t -iTCP:8317 -sTCP:LISTEN 2>/dev/null | head -1
}
launchd_owns_listener() {
  manager=$(launchd_pid)
  listener=$(listener_pid)
  [ -n "$manager" ] && [ "$manager" = "$listener" ]
}
healthy() {
  for _ in $(seq 1 20); do
    code=$(curl -s -m 2 -o /dev/null -w '%{http_code}' http://127.0.0.1:8317/v1/models || true)
    case "$code" in
      200|401|403) launchd_owns_listener && return 0;;
    esac
    sleep 1
  done
  return 1
}

if reload && healthy; then
  echo "deployed $(basename "$BUILD") -> $TARGET; $LABEL healthy on 8317"
  exit 0
fi

echo "new binary did not come up; rolling back" >&2
launchctl print "$DOMAIN/$LABEL" 2>/dev/null | grep -E 'last exit' >&2 || true
if [ "$HAD_PREVIOUS" = 1 ]; then
  cp -p "$PREV" "$TARGET"
  if reload && healthy; then
    echo "rollback ok" >&2
  else
    echo "rollback binary restored, but $LABEL is not healthy and launchd-owned" >&2
  fi
else
  launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
  rm -f "$TARGET"
  echo "no previous binary existed; removed the failed deployment" >&2
fi
exit 1
