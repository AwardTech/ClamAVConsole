# AwardTech ClamAV Console

A Cockpit dashboard for monitoring and managing an existing ClamAV installation on a RHEL-family Linux server.

![ClamAV Console with ClamAV installed](screenshots/clamav-installed.webp)

**Scope:** ClamAV Console installs only the Cockpit interface and its helper scripts. It does not install, configure, enable, or start ClamAV. Administrators remain responsible for ClamAV packages, repositories, configuration, virus databases, and service operation.

## Features

The dashboard has six tabs:

- **Overview** — ClamD and FreshClam service state, daemon response, ClamAV version, signature database inventory, database size and last update time.
- **Database** — signature database details, recent FreshClam activity, and a manual database update action. The manual action detects the active FreshClam systemd unit, temporarily stops it, runs `/usr/bin/freshclam`, and then attempts to restart the same unit. Both `clamav-freshclam.service` and `freshclam.service` are supported.
- **Manual Scan** — on-demand file, directory, or full-filesystem scans using the existing ClamD daemon through `clamdscan`. Scans are read-only; the Console does not delete, move, or quarantine files.
- **Scheduled Scans** — optional daily or weekly read-only scans. No scheduled scan is configured by default. The dashboard creates the required systemd service and timer when an administrator saves a schedule.
- **Scan Exclusions** — add and remove existing absolute file or directory paths. The helper maintains a Console-managed `ExcludePath` block in `/etc/clamd.d/scan.conf`, backs up the configuration before changes, restarts `clamd@scan`, and checks that ClamD responds.
- **Diagnostics** — collected command output and service/database details for troubleshooting.

Status information refreshes every 30 seconds. The Console version is displayed in the connection strip.

## First-run ClamAV setup

![ClamAV Console with ClamAV not installed](screenshots/clamav-not-installed.webp)

On startup, the Console checks for these executables:

- `clamscan`
- `clamdscan`
- `freshclam`
- `sigtool`
- `clamd`

If one or more are unavailable, the Overview tab displays a first-run setup guide. The same procedure is documented below for administrators who prefer to prepare ClamAV before opening Cockpit.

**Compatibility and testing:** ClamAV Console has been tested on **Red Hat Enterprise Linux (RHEL) 9.9 using the EPEL 9 ClamAV packages**. It has **not been tested on any other Linux distributions or versions**. No compatibility with Rocky Linux, AlmaLinux, other RHEL 9 minor releases, or other operating systems is currently claimed.

**Important:** ClamAV Console does not install, configure, enable or start ClamAV. The commands below are run by the server administrator. They describe the EPEL 9 package layout tested on RHEL 9.9; service names, users and configuration paths may differ elsewhere.

### 1. Enable the required repositories

**RHEL 9:** enable CodeReady Builder and install the EPEL release package:

```bash
subscription-manager repos --enable codeready-builder-for-rhel-9-$(arch)-rpms
dnf install https://dl.fedoraproject.org/pub/epel/epel-release-latest-9.noarch.rpm
```

**Rocky Linux 9 / AlmaLinux 9:** install the DNF plugins and EPEL release package, then enable CRB:

```bash
dnf install dnf-plugins-core epel-release
dnf config-manager --set-enabled crb
```

### 2. Install ClamAV

```bash
dnf install clamav clamav-freshclam clamd
```

### 3. Configure FreshClam and download the initial databases

Edit `/etc/freshclam.conf`:

- Ensure the `Example` directive is commented out as `#Example`.
- Set the database owner to the EPEL package account:

```text
DatabaseOwner clamupdate
```

Ensure the database directory exists with the expected ownership:

```bash
install -d -o clamupdate -g clamupdate /var/lib/clamav
```

Download and test the initial signature databases:

```bash
freshclam
```

### 4. Configure the ClamD scanner

Edit `/etc/clamd.d/scan.conf`:

- Ensure `Example` is commented out as `#Example`.
- Keep the package's active `User clamscan` setting.
- Enable one local socket directive and its permissions. Remove any duplicate active `LocalSocket` line:

```text
LocalSocket /run/clamd.scan/clamd.sock
LocalSocketMode 660
```

The default database directory is `/var/lib/clamav`. TCP listening is not required for this local Cockpit plugin.

### 5. Enable and start the services

```bash
systemctl enable --now clamav-freshclam.service
systemctl enable --now clamd@scan.service
```

### 6. Verify the installation

```bash
systemctl status clamav-freshclam.service --no-pager
systemctl status clamd@scan.service --no-pager
clamdscan --ping=5
clamdscan --fdpass /etc/hostname
```

ClamD should respond with `PONG`, and the test file should report `OK`. Confirm that the database files have been created in `/var/lib/clamav`.

### 7. Load ClamAV Console

Once all five required executables are available, refresh the browser with **Ctrl+F5**. The full dashboard will then load.

The Console does not run any of the setup commands above. Repository enablement, package installation, configuration and service operation remain under administrator control.

## Requirements

- RHEL 9 or Rocky Linux 9. Developed and tested on RHEL 9.9; Rocky Linux compatibility has not been independently tested.
- Cockpit installed and accessible.
- An existing, administrator-configured ClamAV installation providing the five executables above.
- The ClamD service and configuration expected by the tested EPEL 9 package layout: `clamd@scan.service`, `/etc/clamd.d/scan.conf`, `/etc/freshclam.conf`, and `/var/lib/clamav/`. FreshClam service detection supports either `clamav-freshclam.service` or `freshclam.service`.
- An administrator account permitted to use Cockpit superuser access.

The Console does not configure ClamAV services or alter repository configuration.

## Installation

Clone the repository on the server:

```bash
git clone https://github.com/AwardTech/ClamAVConsole.git
cd ClamAVConsole
sudo ./install.sh
```

The installer:

- Installs the Cockpit interface under `/usr/share/cockpit/clamavconsole/`.
- Installs the two supporting scripts under `/usr/libexec/`.
- Applies the tested file ownership and permissions.
- Creates `/etc/clamavconsole/` only if it does not already exist.
- Preserves existing Console runtime files and does not overwrite ClamAV configuration.
- Runs `restorecon` on installed paths when SELinux tools are available.

Refresh the Cockpit page after installation. The installer does not restart Cockpit or ClamAV.

### Installed files

| Repository file | Installed location | Mode |
|---|---|---:|
| `cockpit/app.js` | `/usr/share/cockpit/clamavconsole/app.js` | `0644` |
| `cockpit/clamav.css` | `/usr/share/cockpit/clamavconsole/clamav.css` | `0644` |
| `cockpit/dashboard.html` | `/usr/share/cockpit/clamavconsole/dashboard.html` | `0644` |
| `cockpit/manifest.json` | `/usr/share/cockpit/clamavconsole/manifest.json` | `0644` |
| `scripts/clamavconsole-scan` | `/usr/libexec/clamavconsole-scan` | `0755` |
| `scripts/clamavconsole-exclusions` | `/usr/libexec/clamavconsole-exclusions` | `0755` |

The Cockpit plugin directory is installed as `root:root` with mode `2755`. Supporting scripts are installed as `root:root`.

## Runtime data and configuration

ClamAV Console stores its runtime data under `/etc/clamavconsole/`:

- `schedule.json` — schedule selected in the Scheduled Scans tab.
- `exclusions.json` — paths managed by the Scan Exclusions tab.

When a schedule is saved, the dashboard creates `/etc/systemd/system/clamavconsole-scan.service` and `/etc/systemd/system/clamavconsole-scan.timer`, then enables the timer. Disabling scheduled scans removes those generated units and the schedule file.

When exclusions are changed, the helper backs up `/etc/clamd.d/scan.conf` to `/root/scan.conf.clamavconsole-<timestamp>.bak` before applying its managed block. ClamD is restarted to apply changes. An active scan may be interrupted by this restart.

## Uninstallation

Run:

```bash
sudo ./uninstall.sh
```

The uninstaller asks for confirmation, disables and removes the Console's generated scheduled-scan units if present, and removes the Cockpit interface and helper scripts.

For safety, it **does not remove ClamAV, ClamAV configuration, virus databases, or `/etc/clamavconsole/` runtime data**. Exclusions previously added by ClamAV Console remain in the managed block in `/etc/clamd.d/scan.conf` and continue to apply. Review that file and its backup under `/root/` before manually removing the managed block if desired.

## Project scope

ClamAV Console provides a Cockpit interface to monitor an existing ClamAV installation, manually update virus databases, and configure read-only manual and scheduled scans and scan exclusions. It is not a ClamAV installer or a general ClamAV deployment/configuration tool.

## License

MIT. See [LICENSE](LICENSE).

## Maintainer

[AwardTech](https://github.com/AwardTech)
