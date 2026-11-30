#!/bin/bash
# A script for the "first check" of TODO 103 (macOS only). It checks whether, when `npm run app` is remade with a self-signed code-signing
# certificate, the keychain confirmation ("aios Safe Storage") keeps appearing. For the procedure, see todo/103.md (verification steps 1–7 under
# "status of the preparation …").
#
#   npm run verify:selfsign          == bash scripts/verify-selfsign.sh all
#   bash scripts/verify-selfsign.sh cert    only makes the certificate (if it is missing)
#   bash scripts/verify-selfsign.sh build   remakes with AIOS_SIGN_IDENTITY + shows codesign -dv
#                                           (the shell's target stays as it is. It is made with make-app.mjs of the repo the target points at)
#   bash scripts/verify-selfsign.sh sign    only re-signs, without remaking (scripts/sign-app.mjs, TODO 375)
#   bash scripts/verify-selfsign.sh check   compares with the immediately previous cdhash
#
# Before each stage, the screen shows "a password or a click is needed here". Clicks on native dialogs and typing the keychain password
# cannot be done from this script — the owner does them by hand.
#
# Prerequisite: this has nothing to do with the repo's backend CLI (it concerns signing only). The path is covered by lint:terms,
# but it contains no forbidden word.
set -euo pipefail

if [ "$(uname -s)" != "Darwin" ]; then
  echo "verify-selfsign: macOS only." >&2
  exit 1
fi

here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/.." && pwd)
work="/tmp/aios-selfsign"
mkdir -p "$work"

CERT_NAME="${AIOS_SIGN_IDENTITY:-aios dev}"
KEYCHAIN="${AIOS_SELFSIGN_KEYCHAIN:-$HOME/Library/Keychains/login.keychain-db}"
APP_PATH="${AIOS_SELFSIGN_APP:-$HOME/Applications/aios.app}"

log() { echo "verify-selfsign: $*"; }
step() { echo; echo "== $* =="; }
need_human() { echo "  -> [manual step needed] $*"; }

# --- cert ---------------------------------------------------------------------
# Makes a self-signed code-signing certificate in the login keychain. If a signing identity with the same name already exists,
# it does nothing (it only reads `security find-identity`, and writes nothing).
cmd_cert() {
  step "Certificate (${CERT_NAME})"
  if security find-identity -v -p codesigning 2>/dev/null | grep -qF "\"${CERT_NAME}\""; then
    log "A signing identity named \"${CERT_NAME}\" already exists. Not recreating it."
    log "To recreate it, first delete the certificate and private key in Keychain Access.app."
    return 0
  fi

  if ! command -v openssl >/dev/null 2>&1; then
    log "openssl is not available, so it cannot be created automatically. Use procedure (b):"
    print_manual_cert_steps
    return 1
  fi

  local key="$work/cert.key.pem"
  local crt="$work/cert.pem"
  local p12="$work/cert.p12"
  local pass
  pass=$(openssl rand -base64 24)

  log "Creating a self-signed certificate with openssl req (RSA 2048, 10 years, with the code-signing extension)."
  if ! openssl req -x509 -newkey rsa:2048 -keyout "$key" -out "$crt" -days 3650 -nodes \
    -subj "/CN=${CERT_NAME}" \
    -addext "extendedKeyUsage=codeSigning" \
    -addext "keyUsage=digitalSignature" \
    >/dev/null 2>&1; then
    log "openssl req failed. Use procedure (b):"
    print_manual_cert_steps
    return 1
  fi

  # The macOS keychain (Security.framework) may be unable to read PKCS#12 that uses OpenSSL 3.x's default encryption (AES-256-CBC). For
  # compatibility, it is written out with -legacy (RC2/3DES). With an older or differently built openssl where -legacy is not available
  # (no legacy provider), it falls back to a plain export.
  log "Exporting to PKCS#12 (for security import)."
  if ! openssl pkcs12 -export -legacy -out "$p12" -inkey "$key" -in "$crt" \
      -passout "pass:${pass}" >/dev/null 2>&1; then
    if ! openssl pkcs12 -export -out "$p12" -inkey "$key" -in "$crt" \
        -passout "pass:${pass}" >/dev/null 2>&1; then
      log "openssl pkcs12 failed. Use procedure (b):"
      print_manual_cert_steps
      return 1
    fi
  fi

  need_human "You may be asked for the login keychain password (security import / add-trusted-cert)."
  need_human "If an \"Always Allow\" or administrator dialog appears, allow it."
  read -r -p "Press Enter to continue (Ctrl-C to abort): " _ || true

  log "Importing the private key and certificate into the login keychain with security import (accessible from codesign)."
  security import "$p12" -k "$KEYCHAIN" -P "$pass" -T /usr/bin/codesign -T /usr/bin/security

  log "Trusting it for code signing with security add-trusted-cert (self-signed certificates are not trusted by default)."
  security add-trusted-cert -r trustRoot -p codeSign -k "$KEYCHAIN" "$crt"

  rm -f "$key" "$p12"
  log "Done. Check with: security find-identity -v -p codesigning"
}

print_manual_cert_steps() {
  cat <<'EOF'
  Manual procedure (Keychain Access.app):
    1. Open Keychain Access.app.
    2. Menu: Keychain Access -> Certificate Assistant -> Create a Certificate...
    3. Name: "aios dev" (match AIOS_SIGN_IDENTITY).
       Identity Type: Self Signed Root. Certificate Type: Code Signing.
    4. Choose "Let me override defaults" and use a 2048-bit key and a longer validity period (the defaults also work).
    5. After creating it, check that it went into the "login" keychain, not "System".
    6. Double-click the certificate -> expand "Trust" -> set "Code Signing" to "Always Trust".
  When done: bash scripts/verify-selfsign.sh build
EOF
}

# --- build ---------------------------------------------------------------------
# Remakes the shell with AIOS_SIGN_IDENTITY=<certificate name>, and shows the key points of codesign -dv in a table.
#
# TODO 375: it used to call `npm run app`, but that changes the shell's target (Contents/Resources/app) to this repo (the dogfood shell points
# at aios-stable). Now it remakes the shell with the make-app.mjs in the repo that the current target points at (so the target does not change).
# Only when the target cannot be read, it uses this repo.
app_running() { pgrep -f "$APP_PATH/Contents/MacOS/" >/dev/null 2>&1; }

cmd_build() {
  step "Rebuilding the shell (AIOS_SIGN_IDENTITY=\"${CERT_NAME}\")"
  if app_running; then
    log "$APP_PATH is running. Quit it and run this again." >&2
    exit 1
  fi
  local target
  target=$(readlink "$APP_PATH/Contents/Resources/app" 2>/dev/null || true)
  if [ -n "$target" ] && [ -f "$target/scripts/make-app.mjs" ] && [ -f "$target/out/main/index.js" ]; then
    need_human "The shell will be rebuilt (make-app.mjs of $target; the target stays the same). No password or click should be needed."
    ( cd "$target" && AIOS_SIGN_IDENTITY="$CERT_NAME" node scripts/make-app.mjs "$(dirname "$APP_PATH")" )
  else
    log "Cannot read the shell's target (${target:-none}). Running npm run app in this repo ($root) (the target becomes this repo)."
    need_human "A build and a shell rebuild (npm run app) will run. No password or click should be needed."
    ( cd "$root" && AIOS_SIGN_IDENTITY="$CERT_NAME" npm run app )
  fi

  if [ ! -d "$APP_PATH" ]; then
    log "Shell not found: $APP_PATH" >&2
    exit 1
  fi
  show_signature
}

# --- sign ----------------------------------------------------------------------
# Re-signs only, without remaking (the target and the contents do not change). TODO 375.
cmd_sign() {
  step "Re-signing only (AIOS_SIGN_IDENTITY=\"${CERT_NAME}\")"
  AIOS_SIGN_IDENTITY="$CERT_NAME" node "$root/scripts/sign-app.mjs" "$APP_PATH"
  show_signature
}

show_signature() {
  step "Key points of codesign -dv --verbose=2"
  local out
  out=$(codesign -dv --verbose=2 "$APP_PATH" 2>&1) || true
  echo "$out"
  echo
  printf '%-16s %s\n' "Authority=" "$(printf '%s\n' "$out" | grep -m1 '^Authority=' || echo '(none)')"
  printf '%-16s %s\n' "TeamIdentifier=" "$(printf '%s\n' "$out" | grep -m1 '^TeamIdentifier=' || echo '(none)')"
  printf '%-16s %s\n' "Signature=" "$(printf '%s\n' "$out" | grep -m1 '^Signature=' || echo '(none)')"
  local cdhash
  cdhash=$(printf '%s\n' "$out" | grep -m1 '^CDHash=' | sed 's/^CDHash=//')
  printf '%-16s %s\n' "CDHash=" "${cdhash:-(none)}"

  if printf '%s\n' "$out" | grep -q '^Signature=adhoc'; then
    log "Still ad-hoc. Check that AIOS_SIGN_IDENTITY matches the certificate name and that the certificate is in the keychain" >&2
    log "(security find-identity -v -p codesigning)." >&2
    exit 1
  fi

  echo "$cdhash" >> "$work/cdhash.log"
  log "Appended the cdhash to $work/cdhash.log (check compares it with the previous one)."
}

# --- check ---------------------------------------------------------------------
# Looks at the difference of the cdhash from the previous build, and whether the keychain item exists.
cmd_check() {
  step "cdhash history"
  if [ -s "$work/cdhash.log" ]; then
    tail -5 "$work/cdhash.log" | nl -ba
    local n
    n=$(wc -l < "$work/cdhash.log" | tr -d ' ')
    if [ "$n" -ge 2 ]; then
      local a b
      a=$(tail -2 "$work/cdhash.log" | head -1)
      b=$(tail -1 "$work/cdhash.log")
      if [ "$a" = "$b" ]; then
        log "The last two cdhash values are the same. The shell may not have been rebuilt (run build again)."
      else
        log "The last two cdhash values differ -> the cdhash changes with every rebuild (same as ad-hoc)."
        log "If no keychain prompt appears on the second launch even so, that is evidence that the certificate (designated requirement)"
        log "guarantees identity independently of the cdhash."
      fi
    fi
  else
    log "cdhash.log not found. Run build twice first."
  fi

  step "The \"aios Safe Storage\" keychain item"
  if security find-generic-password -s "aios Safe Storage" >/dev/null 2>&1; then
    log "The item exists (the DB key can be decrypted = \"Always Allow\" was pressed at least once)."
    need_human "Whether the certificate is in the ACL can be seen with security dump-keychain -a (a confirmation dialog may appear). Not automated."
  else
    log "The item does not exist. The app has not been launched and allowed yet, or the DB is not encrypted."
  fi
}

# --- all -----------------------------------------------------------------------
cmd_all() {
  step "TODO 103 verification (all)"
  cat <<EOF
What will happen (steps 1-7 of the verification procedure in todo/103.md):
  1. cert  - Create the self-signed certificate "${CERT_NAME}" (if missing). You may be asked for the keychain password.
  2. build - Rebuild the shell with AIOS_SIGN_IDENTITY="${CERT_NAME}" (the target stays the same).
  3. Launch ${APP_PATH} once here, and press "Always Allow" if the "aios Safe Storage" prompt appears.
     (This script cannot operate native dialogs. Click by hand.)
  4. Run build once more (the cdhash should change, but the signing identity = certificate name stays the same).
  5. Launch ${APP_PATH} again and check by eye whether a prompt appears.
  6. check - Show the cdhash history and whether the Safe Storage item exists.
  7. Write the result to $work/result.md (the project guide itself is not rewritten; only a draft is printed).
EOF

  cmd_cert
  cmd_build

  echo
  need_human "Launch ${APP_PATH} now, and press \"Always Allow\" if the \"aios Safe Storage\" keychain prompt appears."
  need_human "After confirming it launched, quit it (Cmd-Q) and come back here."
  read -r -p "Press Enter after pressing 'Always Allow' and quitting: " _ || true

  cmd_build

  echo
  need_human "Launch ${APP_PATH} again."
  read -r -p "Did a confirmation dialog appear? [y/N] " shown
  shown=${shown:-N}

  cmd_check

  {
    echo "# TODO 103 verification result ($(date '+%Y-%m-%d %H:%M'))"
    echo
    echo "- Certificate name (AIOS_SIGN_IDENTITY): ${CERT_NAME}"
    echo "- Did the keychain prompt appear on launch after the second rebuild: ${shown}"
    echo
    echo "## codesign -dv --verbose=2 ${APP_PATH}"
    echo '```'
    codesign -dv --verbose=2 "$APP_PATH" 2>&1 || true
    echo '```'
    echo
    echo "## cdhash history"
    echo '```'
    cat "$work/cdhash.log" 2>/dev/null || echo "(none)"
    echo '```'
    echo
    if [ "$shown" = "y" ] || [ "$shown" = "Y" ]; then
      echo "## Conclusion (draft)"
      echo "Stage 1 (self-signed + curl distribution) does not hold. The keychain prompt appeared even with a self-signed certificate."
      echo "Draft addition to the \`~/Applications/aios.app\` section of the project guide:"
      echo '> **Even when signed with a self-signed certificate (AIOS_SIGN_IDENTITY), the keychain prompt appeared after every rebuild** (measured 2026-09-28).'
      echo '> It is treated the same as ad-hoc. The cause is unconfirmed (certificate trust settings, a missing identifier, etc.). TODO 103 stays under investigation.'
    else
      echo "## Conclusion (draft)"
      echo "Stage 1 (self-signed + curl distribution) looks viable. No prompt appeared after the second rebuild."
      echo "Draft addition to the \`~/Applications/aios.app\` section of the project guide:"
      echo '> **When signed with a self-signed certificate (`AIOS_SIGN_IDENTITY`), no keychain prompt appears even after a rebuild** (measured 2026-09-28).'
      echo '> This is because the designated requirement is bound to the certificate. Stage 1 of TODO 103 holds on this basis.'
    fi
  } > "$work/result.md"

  step "Wrote: $work/result.md"
  cat "$work/result.md"
}

case "${1:-all}" in
  cert) cmd_cert ;;
  build) cmd_build ;;
  sign) cmd_sign ;;
  check) cmd_check ;;
  all) cmd_all ;;
  *)
    echo "Usage: $0 [cert|build|sign|check|all]" >&2
    exit 1
    ;;
esac
