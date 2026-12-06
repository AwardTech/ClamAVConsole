#!/usr/bin/env bash
set -euo pipefail

if [[ ${EUID} -ne 0 ]]; then
    echo "Please run the uninstaller as root: sudo ./uninstall.sh" >&2
    exit 1
fi

cat <<'NOTICE'
This removes the ClamAV Console Cockpit interface and helper scripts.
It does not remove ClamAV, ClamAV configuration, virus databases, or Console
runtime state. Any ClamD exclusions previously added by the Console remain in
/etc/clamd.d/scan.conf and continue to apply until removed by an administrator.
NOTICE
read -r -p "Continue with ClamAV Console removal? [y/N] " answer
case "$answer" in
    y|Y|yes|YES) ;;
    *) echo "Uninstall cancelled."; exit 0 ;;
esac

if [[ -f /etc/systemd/system/clamavconsole-scan.timer ]]; then
    systemctl disable --now clamavconsole-scan.timer 2>/dev/null || true
fi
rm -f /etc/systemd/system/clamavconsole-scan.timer /etc/systemd/system/clamavconsole-scan.service
systemctl daemon-reload
rm -rf /usr/share/cockpit/clamavconsole
rm -f /usr/libexec/clamavconsole-scan /usr/libexec/clamavconsole-exclusions

echo "ClamAV Console files removed."
echo "Runtime data remains in /etc/clamavconsole (if present)."
echo "Review /etc/clamd.d/scan.conf if you also want to remove Console-managed exclusions."
