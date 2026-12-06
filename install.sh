#!/usr/bin/env bash
set -euo pipefail

if [[ ${EUID} -ne 0 ]]; then
    echo "Please run this installer as root: sudo ./install.sh" >&2
    exit 1
fi

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
COCKPIT_SOURCE="$SCRIPT_DIR/cockpit"
SCRIPTS_SOURCE="$SCRIPT_DIR/scripts"
COCKPIT_DEST="/usr/share/cockpit/clamavconsole"

for file in app.js clamav.css dashboard.html manifest.json; do
    [[ -f "$COCKPIT_SOURCE/$file" ]] || { echo "Missing package file: $COCKPIT_SOURCE/$file" >&2; exit 1; }
done
for file in clamavconsole-scan clamavconsole-exclusions; do
    [[ -f "$SCRIPTS_SOURCE/$file" ]] || { echo "Missing package file: $SCRIPTS_SOURCE/$file" >&2; exit 1; }
done

if [[ ! -d /usr/share/cockpit ]]; then
    echo "Cockpit does not appear to be installed (/usr/share/cockpit is missing)." >&2
    echo "Install and configure Cockpit separately, then rerun this installer." >&2
    exit 1
fi

install -d -o root -g root -m 2755 "$COCKPIT_DEST"
install -o root -g root -m 0644 "$COCKPIT_SOURCE/app.js" "$COCKPIT_DEST/app.js"
install -o root -g root -m 0644 "$COCKPIT_SOURCE/clamav.css" "$COCKPIT_DEST/clamav.css"
install -o root -g root -m 0644 "$COCKPIT_SOURCE/dashboard.html" "$COCKPIT_DEST/dashboard.html"
install -o root -g root -m 0644 "$COCKPIT_SOURCE/manifest.json" "$COCKPIT_DEST/manifest.json"
install -o root -g root -m 0755 "$SCRIPTS_SOURCE/clamavconsole-scan" /usr/libexec/clamavconsole-scan
install -o root -g root -m 0755 "$SCRIPTS_SOURCE/clamavconsole-exclusions" /usr/libexec/clamavconsole-exclusions

# Create runtime storage only when absent; never overwrite existing state.
if [[ ! -e /etc/clamavconsole ]]; then
    install -d -o root -g root -m 0750 /etc/clamavconsole
elif [[ ! -d /etc/clamavconsole ]]; then
    echo "/etc/clamavconsole exists but is not a directory; refusing to continue." >&2
    exit 1
fi

if command -v restorecon >/dev/null 2>&1; then
    restorecon -RF "$COCKPIT_DEST" /usr/libexec/clamavconsole-scan /usr/libexec/clamavconsole-exclusions /etc/clamavconsole 2>/dev/null || true
fi

echo "ClamAV Console has been installed."
echo "Cockpit files: $COCKPIT_DEST"
echo "Supporting scripts: /usr/libexec/clamavconsole-*"
echo "Existing /etc/clamavconsole runtime data was preserved."
echo "Refresh the Cockpit page to load ClamAV Console."
echo "This installer does not install, configure, enable or start ClamAV."
