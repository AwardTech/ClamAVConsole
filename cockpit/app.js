/* AwardTech ClamAV Console - Cockpit client */
(() => {
    "use strict";

    const CONSOLE_VERSION = "v1.0.2";
    const POLL_INTERVAL_MS = 30000;
    const $ = (id) => document.getElementById(id);
    let polling = false;
    let updating = false;
    let scanProcess = null;
    let scanStartedAt = 0;
    let scanElapsedTimer = null;
    let scanOutputBuffer = "";
    let scanCounters = { files: 0, infected: 0, errors: 0 };

    // Prefer the active FreshClam unit; support both common service names.
    const FRESHCLAM_UNIT_SCRIPT = [
        "for unit in clamav-freshclam.service freshclam.service; do",
        "    if systemctl is-active --quiet \"$unit\"; then printf '%s\\n' \"$unit\"; exit 0; fi",
        "done",
        "for unit in clamav-freshclam.service freshclam.service; do",
        "    if systemctl is-enabled --quiet \"$unit\"; then printf '%s\\n' \"$unit\"; exit 0; fi",
        "done",
        "for unit in clamav-freshclam.service freshclam.service; do",
        "    if systemctl cat \"$unit\" >/dev/null 2>&1; then printf '%s\\n' \"$unit\"; exit 0; fi",
        "done",
        "printf '%s\\n' clamav-freshclam.service"
    ].join("\n");

    function run(command, args = [], options = {}) {
        return cockpit.spawn([command, ...args], {
            superuser: "require",
            err: "message",
            ...options
        }).then((output) => ({ ok: true, output: String(output).trim() }))
          .catch((error) => ({ ok: false, output: error && error.message ? error.message : String(error) }));
    }

    function setText(id, value) {
        const node = $(id);
        if (node) node.textContent = value == null || value === "" ? "—" : value;
    }

    function setIndicator(id, state) {
        const node = $(id);
        if (!node) return;
        node.classList.remove("active", "warning", "failed");
        if (state === "active") node.classList.add("active");
        if (state === "warning") node.classList.add("warning");
        if (state === "failed") node.classList.add("failed");
    }

    function parseKeyValue(text, key) {
        const match = text.match(new RegExp("^" + key + "\\s+(.+)$", "m"));
        return match ? match[1].trim() : "Not explicitly configured";
    }

    function formatBytes(bytes) {
        if (!Number.isFinite(bytes) || bytes <= 0) return "—";
        const units = ["B", "KB", "MB", "GB", "TB"];
        let value = bytes, index = 0;
        while (value >= 1024 && index < units.length - 1) { value /= 1024; index++; }
        return value.toFixed(index === 0 ? 0 : 1) + " " + units[index];
    }

    function formatDate(epoch) {
        return epoch ? new Date(epoch * 1000).toLocaleString() : "—";
    }

    function renderDatabaseTable(info) {
        const body = $("database-table-body");
        body.replaceChildren();
        if (!info.length) {
            const row = document.createElement("tr");
            const cell = document.createElement("td");
            cell.colSpan = 4;
            cell.className = "empty-cell";
            cell.textContent = "No signature database information was returned.";
            row.appendChild(cell);
            body.appendChild(row);
            return;
        }
        info.forEach((item) => {
            const row = document.createElement("tr");
            [item.name, item.version || "—", item.signatures || "—", formatDate(item.mtime)].forEach((value) => {
                const cell = document.createElement("td");
                cell.textContent = value;
                row.appendChild(cell);
            });
            body.appendChild(row);
        });
    }

    async function fetchStatus() {
        if (polling || updating) return;
        const freshclamUnitResult = await run("bash", ["-lc", FRESHCLAM_UNIT_SCRIPT]);
        const freshclamUnit = freshclamUnitResult.ok && freshclamUnitResult.output
            ? freshclamUnitResult.output.trim()
            : "clamav-freshclam.service";
        polling = true;
        const refresh = $("refresh-btn");
        refresh.disabled = true;
        setText("connection-message", "Collecting local ClamAV status…");

        const commands = [
            ["hostname", ["-f"]],
            ["systemctl", ["is-active", "clamd@scan"]],
            ["systemctl", ["is-active", freshclamUnit]],
            ["systemctl", ["is-enabled", "clamd@scan"]],
            ["systemctl", ["is-enabled", freshclamUnit]],
            ["clamdscan", ["--ping=3"]],
            ["clamscan", ["--version"]],
            ["bash", ["-lc", "grep -E '^(TCPSocket|TCPAddr|LocalSocket|User|LogSyslog)' /etc/clamd.d/scan.conf 2>/dev/null || true"]],
            ["bash", ["-lc", "find /var/lib/clamav -maxdepth 1 -type f \\( -name '*.cvd' -o -name '*.cld' \\) -printf '%f|%s|%T@\\n' 2>/dev/null | sort"]],
            ["pgrep", ["-a", "-x", "freshclam"]],
            ["bash", ["-lc", `for f in /var/lib/clamav/*.cvd /var/lib/clamav/*.cld; do [ -f "$f" ] || continue; info=$(sigtool --info "$f" 2>/dev/null); ver=$(printf '%s\n' "$info" | awk '/^Version:/ {print $2; exit}'); sig=$(printf '%s\n' "$info" | awk '/^Signatures:/ {print $2; exit}'); printf '%s|%s|%s\n' "$(basename "$f")" "\${ver:--}" "\${sig:--}"; done`]],
            ["bash", ["-lc", `journalctl -u "${freshclamUnit}" -n 35 --no-pager 2>/dev/null || journalctl -t freshclam -n 35 --no-pager 2>/dev/null || true`]],
            ["bash", ["-lc", "grep -E '^(Checks|DatabaseDirectory|DatabaseOwner|LogSyslog|NotifyClamd|ScriptedUpdates)' /etc/freshclam.conf 2>/dev/null || true"]]
        ];

        try {
            const results = await Promise.all(commands.map(([cmd, args]) => run(cmd, args)));
            const [host, clamd, freshclam, clamdEnabled, freshclamEnabled, ping, version, config, db, process, signatureInfo, logs, freshConfig] = results;
            const clamdUp = clamd.ok && clamd.output === "active";
            const freshclamUp = freshclam.ok && freshclam.output === "active";
            const pingOk = ping.ok && /PONG/.test(ping.output);
            const dbFiles = db.ok ? db.output.split("\n").filter(Boolean).map((line) => {
                const [name, size, mtime] = line.split("|");
                return { name, size: Number(size), mtime: Number(mtime) };
            }) : [];
            const sigMap = {};
            if (signatureInfo.ok) signatureInfo.output.split("\n").filter(Boolean).forEach((line) => {
                const [name, dbVersion, signatures] = line.split("|");
                sigMap[name] = { version: dbVersion, signatures };
            });
            const dbInfo = dbFiles.map((file) => ({ ...file, ...(sigMap[file.name] || {}) }));
            const dbBytes = dbFiles.reduce((sum, file) => sum + file.size, 0);
            const newestDb = dbFiles.reduce((latest, file) => Math.max(latest, file.mtime || 0), 0);
            const versionMatch = version.output.match(/ClamAV\s+([^/]+)\/(\d+)\/(.+)$/);
            const cfg = config.ok ? config.output : "";
            const listener = parseKeyValue(cfg, "TCPSocket") !== "Not explicitly configured"
                ? parseKeyValue(cfg, "TCPAddr") + ":" + parseKeyValue(cfg, "TCPSocket")
                : parseKeyValue(cfg, "LocalSocket");
            const dbHealthy = dbFiles.some((file) => /^(main|daily|bytecode)\.(cvd|cld)$/.test(file.name));
            const overallHealthy = clamdUp && freshclamUp && pingOk && dbHealthy;
            const processChecks = process.output.match(/\s-c\s+(\d+)/);
            const checks = parseKeyValue(freshConfig.output, "Checks");

            setText("hostname", host.ok ? host.output : "Unavailable");
            setText("footer-host", host.ok ? host.output : "Local RHEL server");
            setText("clamd-status", clamdUp ? "Running" : (clamd.ok ? clamd.output : "Unknown"));
            setText("freshclam-status", freshclamUp ? "Running" : (freshclam.ok ? freshclam.output : "Unknown"));
            setText("database-status", dbHealthy ? "Present" : "Not detected");
            setIndicator("clamd-indicator", clamdUp ? "active" : "failed");
            setIndicator("freshclam-indicator", freshclamUp ? "active" : "failed");
            setIndicator("database-indicator", dbHealthy ? "active" : "failed");

            const pill = $("overall-status");
            pill.className = "status-pill " + (overallHealthy ? "status-online" : "status-error");
            pill.textContent = overallHealthy ? "Protection services healthy" : "Attention required";
            $("connection-dot").className = "connection-dot " + (overallHealthy ? "connected" : "disconnected");
            setText("connection-message", overallHealthy ? "Connected to local ClamAV services" : "One or more ClamAV checks need attention");
            setText("protection-symbol", overallHealthy ? "✓" : "!");
            setText("protection-title", overallHealthy ? "Services operational" : "Check required");
            setText("protection-detail", overallHealthy ? "ClamD and FreshClam are running and the virus databases are present." : "Review the service indicators and diagnostic output below.");

            setText("clamav-version", versionMatch ? "ClamAV " + versionMatch[1] : (version.ok ? version.output : "Unavailable"));
            setText("database-size", formatBytes(dbBytes));
            setText("database-files", dbFiles.length + " signature database file(s)");
            setText("database-updated", formatDate(newestDb));
            setText("clamd-ping", pingOk ? "PONG" : "No response");
            setText("freshclam-process", process.ok && process.output ? "Running" : "Not detected");
            setText("clamd-listener", listener);
            setText("clamd-user", parseKeyValue(cfg, "User"));
            setText("freshclam-unit", freshclamUnit);
            setText("freshclam-enabled", freshclamEnabled.ok ? freshclamEnabled.output : "Unknown");
            setText("clamd-enabled", clamdEnabled.ok ? clamdEnabled.output : "Unknown");
            setText("freshclam-checks", processChecks ? processChecks[1] + " checks per day" : (checks !== "Not explicitly configured" ? checks + " checks per day" : "2 checks per day (process)"));
            setText("freshclam-auto-state", freshclamUp ? "Active" : "Inactive");
            renderDatabaseTable(dbInfo);
            setText("freshclam-log", logs.output || "No FreshClam journal entries were returned.");

            const now = new Date().toLocaleString();
            setText("last-updated", now);
            setText("footer-updated", now);
            const diagnostic = [
                "=== Service status ===", "clamd@scan: " + clamd.output, freshclamUnit + ": " + freshclam.output,
                "clamd@scan enabled: " + clamdEnabled.output, freshclamUnit + " enabled: " + freshclamEnabled.output,
                "", "=== ClamD ping ===", ping.output, "", "=== ClamAV version ===", version.output,
                "", "=== Selected ClamD configuration ===", config.output,
                "", "=== Virus database files (name | bytes | modified epoch) ===", db.output,
                "", "=== Signature metadata (database | version | signatures) ===", signatureInfo.output,
                "", "=== FreshClam process ===", process.output,
                "", "=== FreshClam configuration (selected directives) ===", freshConfig.output,
                "", "=== Recent FreshClam journal ===", logs.output
            ].join("\n");
            setText("diagnostics", diagnostic);
        } catch (error) {
            setText("connection-message", "Unable to collect ClamAV status: " + error.message);
            $("connection-dot").className = "connection-dot disconnected";
        } finally {
            polling = false;
            refresh.disabled = false;
        }
    }

    function manualUpdate() {
        if (updating || polling) return;
        const confirmed = window.confirm("Run a manual FreshClam database update now?\n\nThe running FreshClam service will be stopped temporarily, the update will run, and the service will be restarted afterwards.");
        if (!confirmed) return;

        updating = true;
        const button = $("update-btn");
        const status = $("update-status");
        button.disabled = true;
        $("refresh-btn").disabled = true;
        status.className = "update-status update-running";
        status.textContent = "Stopping the automatic updater and checking for database updates…";

        const script = `set +e\nunit=$(${FRESHCLAM_UNIT_SCRIPT})\necho "Using FreshClam service: $unit"\nsystemctl stop "$unit" || exit 20\n/usr/bin/freshclam --stdout --verbose\nupdate_rc=$?\nsystemctl start "$unit"\nstart_rc=$?\necho\necho "FreshClam exit code: $update_rc"\necho "Service restart exit code: $start_rc"\nif [ $start_rc -ne 0 ]; then exit 21; fi\nexit $update_rc`;
        let output = "";
        const process = cockpit.spawn(["/bin/bash", "-lc", script], { superuser: "require", err: "message" });
        process.stream((chunk) => {
            output += chunk;
            status.textContent = output.slice(-1800) || "FreshClam is running…";
        });
        process.then(() => {
            status.className = "update-status update-success";
            status.textContent = (output || "FreshClam update completed.").slice(-1800);
        }).catch((error) => {
            status.className = "update-status update-failed";
            status.textContent = ((output ? output + "\n\n" : "") + "Update failed: " + (error.message || String(error))).slice(-1800);
        }).finally(() => {
            updating = false;
            button.disabled = false;
            $("refresh-btn").disabled = false;
            fetchStatus();
        });
    }

    function setScanState(state, kind) {
        setText("scan-state", state);
        const indicator = $("scan-state-indicator");
        indicator.className = "status-light" + (kind ? " " + kind : "");
    }

    function updateScanCounters() {
        setText("scan-files", scanCounters.files.toLocaleString());
        setText("scan-infected", scanCounters.infected.toLocaleString());
        setText("scan-errors", scanCounters.errors.toLocaleString());
    }

    function updateScanElapsed() {
        if (!scanStartedAt) return;
        const seconds = Math.max(0, Math.floor((Date.now() - scanStartedAt) / 1000));
        setText("scan-elapsed", String(Math.floor(seconds / 60)).padStart(2, "0") + ":" + String(seconds % 60).padStart(2, "0"));
    }

    function parseScanOutput(chunk) {
        scanOutputBuffer += chunk;
        const lines = scanOutputBuffer.split(/\r?\n/);
        scanOutputBuffer = lines.pop() || "";
        lines.forEach((line) => {
            if (/^\s*[^:]+:\s+(OK|FOUND|ERROR)$/i.test(line)) scanCounters.files++;
            if (/\bFOUND\s*$/i.test(line)) scanCounters.infected++;
            if (/\bERROR\b/i.test(line) || /Can't open file/i.test(line)) scanCounters.errors++;
        });
        updateScanCounters();
        const output = $("scan-output");
        output.textContent = (output.textContent + chunk).slice(-50000);
        output.scrollTop = output.scrollHeight;
        const bar = $("scan-progress-bar");
        bar.classList.add("scan-indeterminate");
        setText("scan-progress-caption", scanCounters.files.toLocaleString() + " target result(s) received · scan in progress");
    }

    async function loadScanHistory() {
        const result = await run("journalctl", ["-t", "clamavconsole-scan", "-n", "20", "--no-pager", "-o", "short-iso"]);
        setText("scan-history", result.ok && result.output ? result.output : "No scan history recorded yet.");
    }

    async function recordScanHistory(target, outcome, exitCode, counters) {
        const summary = new Date().toISOString() + " | " + outcome + " | target=" + target + " | exit=" + exitCode + " | target_results=" + counters.files + " | infected=" + counters.infected + " | errors=" + counters.errors;
        await run("logger", ["-t", "clamavconsole-scan", "--", summary]);
        await loadScanHistory();
    }

    function scanModeChanged() {
        const mode = $("scan-mode").value;
        const path = $("scan-path");
        const help = $("scan-path-help");
        if (mode === "full") {
            path.value = "/";
            path.disabled = true;
            help.textContent = "Scans the root filesystem recursively. This can take considerable time and may encounter virtual or protected filesystems.";
        } else {
            path.disabled = false;
            help.textContent = mode === "file" ? "Enter the absolute path to one file." : "Enter an absolute directory path. Directory scans are recursive.";
            if (mode === "directory" && path.value === "/") path.value = "/etc";
        }
    }

    function startScan() {
        if (scanProcess || polling || updating) return;
        const mode = $("scan-mode").value;
        const target = mode === "full" ? "/" : $("scan-path").value.trim();
        if (!target || !target.startsWith("/") || target.includes("\u0000")) {
            window.alert("Please enter a valid absolute filesystem path.");
            return;
        }
        if (mode === "file" && (target === "/" || target.endsWith("/"))) {
            window.alert("Please enter the absolute path to an individual file.");
            return;
        }
        if (mode === "directory" && mode !== "full" && target !== "/" && target.endsWith("/")) {
            window.alert("Please enter a directory path without a trailing slash.");
            return;
        }
        if (mode === "full" && !window.confirm("Start a recursive scan of the root filesystem?\n\nThis may take considerable time and consume disk I/O and CPU. No files will be modified.")) return;
        if (mode !== "full" && !window.confirm("Start a ClamAV scan of:\n\n" + target + "\n\nNo files will be modified.")) return;

        scanCounters = { files: 0, infected: 0, errors: 0 };
        scanOutputBuffer = "";
        updateScanCounters();
        $("scan-output").textContent = "Starting ClamD scan…\n";
        setText("scan-target-label", target);
        setText("scan-progress-caption", "Starting scan…");
        $("scan-progress-bar").style.width = "25%";
        $("start-scan-btn").disabled = true;
        $("stop-scan-btn").disabled = false;
        setScanState("Starting", "warning");
        scanStartedAt = Date.now();
        updateScanElapsed();
        scanElapsedTimer = window.setInterval(updateScanElapsed, 1000);

        const args = ["--verbose", "--no-summary", "--stream"];
        if (mode !== "file") args.push("--multiscan");
        args.push(target);
        scanProcess = cockpit.spawn(["/usr/bin/clamdscan", ...args], { superuser: "require", err: "message" });
        scanProcess.stream(parseScanOutput);
        scanProcess.then(async (output) => {
            if (output) parseScanOutput(output);
            finishScan("Completed", "active", 0, target);
        }).catch(async (error) => {
            const problem = error && error.problem ? error.problem : "failed";
            const code = error && Number.isInteger(error.exit_status) ? error.exit_status : -1;
            if (problem === "terminated" || problem === "cancelled") {
                finishScan("Stopped", "warning", code, target);
            } else if (code === 1) {
                finishScan("Threats detected", "warning", code, target);
            } else {
                parseScanOutput("\nScan process error: " + (error.message || String(error)) + "\n");
                finishScan("Failed", "failed", code, target);
            }
        });
    }

    async function finishScan(outcome, indicator, exitCode, target) {
        if (scanElapsedTimer) window.clearInterval(scanElapsedTimer);
        scanElapsedTimer = null;
        scanProcess = null;
        updateScanElapsed();
        setScanState(outcome, indicator);
        $("start-scan-btn").disabled = false;
        $("stop-scan-btn").disabled = true;
        $("scan-progress-bar").classList.remove("scan-indeterminate");
        $("scan-progress-bar").style.width = (outcome === "Completed" || outcome === "Threats detected") ? "100%" : "0%";
        setText("scan-progress-caption", outcome + " · exit status " + exitCode);
        $("scan-output").textContent += "\nScan " + outcome.toLowerCase() + ". Exit status: " + exitCode + ".\n";
        await recordScanHistory(target, outcome, exitCode, scanCounters);
    }

    function stopScan() {
        if (!scanProcess) return;
        if (!window.confirm("Stop the currently running ClamD scan?")) return;
        setScanState("Stopping…", "warning");
        $("stop-scan-btn").disabled = true;
        scanProcess.close("terminated");
    }

    const SCHEDULE_DIR = "/etc/clamavconsole";
    const SCHEDULE_CONFIG = SCHEDULE_DIR + "/schedule.json";
    const SCHEDULE_SERVICE = "/etc/systemd/system/clamavconsole-scan.service";
    const SCHEDULE_TIMER = "/etc/systemd/system/clamavconsole-scan.timer";

    function scheduleMessage(message, kind) {
        const node = $("schedule-message");
        node.className = "update-status" + (kind ? " update-" + kind : "");
        node.textContent = message;
    }

    function scheduleModeChanged() {
        const mode = $("schedule-mode").value;
        $("schedule-options").hidden = mode === "none";
        $("schedule-day").hidden = mode !== "weekly";
        $("schedule-day-label").hidden = mode !== "weekly";
    }

    async function loadSchedule() {
        const timer = await run("systemctl", ["is-active", "clamavconsole-scan.timer"]);
        const enabled = await run("systemctl", ["is-enabled", "clamavconsole-scan.timer"]);
        const next = await run("systemctl", ["list-timers", "clamavconsole-scan.timer", "--no-legend", "--no-pager"]);
        let config = null;
        let configReadError = null;
        try {
            const file = cockpit.file(SCHEDULE_CONFIG, { superuser: "require" });
            const content = await file.read();
            if (content) config = JSON.parse(content);
        } catch (error) {
            configReadError = error && error.message ? error.message : String(error);
        }

        const active = timer.ok && timer.output === "active";
        setText("schedule-status", active ? "Enabled" : "No scheduled scans");
        setIndicator("schedule-indicator", active ? "active" : "");
        setText("schedule-next", active && next.ok && next.output ? next.output.trim().split(/\s{2,}/)[0] : "—");
        setText("schedule-description", config ? (config.mode === "weekly" ? "Weekly · " + config.day + " " + config.time : "Daily · " + config.time) + " · " + config.target : "None");
        if (config) {
            $("schedule-mode").value = config.mode;
            $("schedule-day").value = config.day || "Mon";
            $("schedule-time").value = config.time || "02:00";
            $("schedule-target").value = config.target || "/";
        } else {
            $("schedule-mode").value = "none";
        }
        scheduleModeChanged();
        if (configReadError) {
            scheduleMessage("Unable to read schedule configuration: " + configReadError, "failed");
        } else {
            scheduleMessage(active ? "Scheduled scan configuration loaded and timer is active." : "No schedule is configured. Manual scans only.", "");
        }
    }

    async function saveSchedule() {
        const mode = $("schedule-mode").value;
        const button = $("save-schedule-btn");
        button.disabled = true;
        try {
            if (mode === "none") {
                if (!window.confirm("Disable and remove scheduled scans? Manual scans and ClamAV services will remain available.")) return;
                await run("systemctl", ["disable", "--now", "clamavconsole-scan.timer"]);
                await run("rm", ["-f", SCHEDULE_TIMER, SCHEDULE_SERVICE, SCHEDULE_CONFIG]);
                const reload = await run("systemctl", ["daemon-reload"]);
                if (!reload.ok) throw new Error(reload.output);
                scheduleMessage("Scheduled scans disabled. Manual scanning remains available.", "success");
                await loadSchedule();
                return;
            }
            const time = $("schedule-time").value;
            const target = $("schedule-target").value.trim();
            const day = $("schedule-day").value;
            if (!/^\d{2}:\d{2}$/.test(time) || Number(time.slice(0,2)) > 23 || Number(time.slice(3)) > 59) throw new Error("Enter a valid 24-hour start time.");
            if (!target.startsWith("/") || target.includes("\n") || target.includes("\r") || target.includes("\0")) throw new Error("Enter a valid absolute scan path.");
            if (!window.confirm("Save the " + mode + " scan schedule for " + target + " at " + time + " server local time?")) return;
            const config = JSON.stringify({ mode, day, time, target }, null, 2) + "\n";
            const calendar = mode === "daily" ? "*-*-* " + time + ":00" : day + " *-*-* " + time + ":00";
            const service = "[Unit]\nDescription=ClamAV Console scheduled scan\nAfter=clamd@scan.service\n\n[Service]\nType=oneshot\nExecStart=/usr/libexec/clamavconsole-scan\n";
            const timerUnit = "[Unit]\nDescription=ClamAV Console scheduled scan timer\n\n[Timer]\nOnCalendar=" + calendar + "\nPersistent=true\nUnit=clamavconsole-scan.service\n\n[Install]\nWantedBy=timers.target\n";
            const mkdir = await run("mkdir", ["-p", SCHEDULE_DIR]);
            if (!mkdir.ok) throw new Error(mkdir.output);
            await cockpit.file(SCHEDULE_CONFIG, { superuser: "require" }).replace(config);
            await cockpit.file(SCHEDULE_SERVICE, { superuser: "require" }).replace(service);
            await cockpit.file(SCHEDULE_TIMER, { superuser: "require" }).replace(timerUnit);
            const reload = await run("systemctl", ["daemon-reload"]);
            if (!reload.ok) throw new Error(reload.output);
            const enable = await run("systemctl", ["enable", "--now", "clamavconsole-scan.timer"]);
            if (!enable.ok) throw new Error(enable.output);
            scheduleMessage("Schedule saved and timer enabled. No files will be modified by the scan.", "success");
            await loadSchedule();
        } catch (error) {
            scheduleMessage("Unable to save schedule: " + (error.message || String(error)), "failed");
        } finally {
            button.disabled = false;
        }
    }


    const EXCLUSION_HELPER = "/usr/libexec/clamavconsole-exclusions";

    function exclusionMessage(message, kind) {
        const node = $("exclusion-message");
        node.className = "update-status" + (kind ? " update-" + kind : "");
        node.textContent = message;
    }

    function renderExclusions(paths) {
        const list = $("exclusion-list");
        list.replaceChildren();
        if (!paths.length) {
            const empty = document.createElement("div");
            empty.className = "empty-exclusions";
            empty.textContent = "No exclusions configured. All paths are eligible for scanning.";
            list.appendChild(empty);
            return;
        }
        paths.forEach((path) => {
            const row = document.createElement("div");
            row.className = "exclusion-row";
            const value = document.createElement("code");
            value.textContent = path;
            const remove = document.createElement("button");
            remove.type = "button";
            remove.className = "danger-button exclusion-remove";
            remove.textContent = "Remove";
            remove.addEventListener("click", () => removeExclusion(path));
            row.append(value, remove);
            list.appendChild(row);
        });
    }

    async function loadExclusions() {
        const result = await run(EXCLUSION_HELPER, ["list"]);
        if (!result.ok) {
            exclusionMessage("Unable to read exclusions: " + result.output, "failed");
            renderExclusions([]);
            return;
        }
        try {
            const paths = JSON.parse(result.output || "[]");
            if (!Array.isArray(paths)) throw new Error("Unexpected exclusion data.");
            renderExclusions(paths);
            exclusionMessage(paths.length ? paths.length + " exclusion(s) configured." : "No exclusions are configured.", "");
        } catch (error) {
            exclusionMessage("Unable to parse exclusions: " + error.message, "failed");
        }
    }

    async function changeExclusion(action, path) {
        if (!window.confirm((action === "add" ? "Add this exclusion?" : "Remove this exclusion?") +
            "\n\n" + path + "\n\nClamD will be restarted to apply the change. Any active scan may be interrupted.")) return;
        const button = action === "add" ? $("add-exclusion-btn") : null;
        if (button) button.disabled = true;
        exclusionMessage("Updating ClamD exclusions and restarting the daemon…", "running");
        try {
            const result = await run(EXCLUSION_HELPER, [action, path]);
            if (!result.ok) throw new Error(result.output);
            exclusionMessage(result.output || "Exclusions updated and ClamD restarted successfully.", "success");
            $("exclusion-path").value = "";
            await loadExclusions();
        } catch (error) {
            exclusionMessage("Exclusion change failed: " + error.message, "failed");
        } finally {
            if (button) button.disabled = false;
        }
    }

    function addExclusion() {
        const path = $("exclusion-path").value.trim();
        if (!path || !path.startsWith("/") || path.includes("\n") || path.includes("\r")) {
            exclusionMessage("Enter a valid absolute file or directory path.", "failed");
            return;
        }
        changeExclusion("add", path);
    }

    function removeExclusion(path) {
        changeExclusion("remove", path);
    }


    function activateTab(name) {
        document.querySelectorAll(".dashboard-tab").forEach((tab) => {
            const selected = tab.dataset.tab === name;
            tab.classList.toggle("active", selected);
            tab.setAttribute("aria-selected", selected ? "true" : "false");
            tab.tabIndex = selected ? 0 : -1;
        });
        document.querySelectorAll(".tab-panel").forEach((panel) => {
            const selected = panel.dataset.panel === name;
            panel.classList.toggle("active", selected);
            panel.hidden = !selected;
        });
    }

    function initialiseTabs() {
        document.querySelectorAll(".dashboard-tab").forEach((tab) => {
            tab.addEventListener("click", () => activateTab(tab.dataset.tab));
            tab.addEventListener("keydown", (event) => {
                const tabs = Array.from(document.querySelectorAll(".dashboard-tab"));
                const index = tabs.indexOf(tab);
                let next = index;
                if (event.key === "ArrowRight") next = (index + 1) % tabs.length;
                else if (event.key === "ArrowLeft") next = (index - 1 + tabs.length) % tabs.length;
                else if (event.key === "Home") next = 0;
                else if (event.key === "End") next = tabs.length - 1;
                else return;
                event.preventDefault();
                tabs[next].focus();
                activateTab(tabs[next].dataset.tab);
            });
        });
        activateTab("overview");
    }

    async function checkClamAVInstallation() {
        // These are the ClamAV executables required by the existing dashboard.
        const check = await run("/usr/bin/bash", ["-lc", 'for cmd in clamscan clamdscan freshclam sigtool clamd; do command -v "$cmd" >/dev/null 2>&1 || printf "%s\n" "$cmd"; done']);
        return check.ok ? check.output.split("\n").filter(Boolean) : ["Unable to verify ClamAV executables: " + check.output];
    }

    function showNotInstalled(missing) {
        const tabs = document.querySelectorAll(".dashboard-tab");
        tabs.forEach((tab) => {
            if (tab.dataset.tab !== "overview") tab.remove();
        });
        document.querySelectorAll(".tab-panel").forEach((panel) => {
            if (panel.dataset.panel !== "overview") panel.remove();
        });

        $("refresh-btn").hidden = true;
        const status = $("overall-status");
        status.className = "status-pill status-warning";
        status.textContent = "ClamAV not installed";
        $("connection-dot").className = "connection-dot disconnected";
        $("connection-message").textContent = "ClamAV Console is running; ClamAV is not installed on this server.";
        Array.from(document.querySelector(".connection-strip").children).slice(2).forEach((node) => { if (node.id !== "console-version-container") node.hidden = true; });
        $("panel-overview").innerHTML = `
            <section class="metric-card clamav-missing-card">
                <div class="clamav-missing-heading">
                    <span class="clamav-missing-symbol" aria-hidden="true">!</span>
                    <div>
                        <h2>ClamAV is not installed</h2>
                        <p>ClamAV Console has loaded successfully, but the required ClamAV programs were not found on this server.</p>
                    </div>
                </div>
                <h3>Set up ClamAV on RHEL 9, Rocky Linux 9 or AlmaLinux 9</h3>
                <p>This is an administrator-guided setup. Run the commands as root or prefix them with <code>sudo</code>. ClamAV Console will not install or configure ClamAV for you.</p>

                <h4>1. Enable the required repositories</h4>
                <p><strong>RHEL 9:</strong> enable CodeReady Builder and install the EPEL release package:</p>
                <pre class="clamav-install-command">subscription-manager repos --enable codeready-builder-for-rhel-9-$(arch)-rpms
dnf install https://dl.fedoraproject.org/pub/epel/epel-release-latest-9.noarch.rpm</pre>
                <p><strong>Rocky Linux 9 / AlmaLinux 9:</strong> enable CRB and install EPEL:</p>
                <pre class="clamav-install-command">dnf install dnf-plugins-core epel-release
dnf config-manager --set-enabled crb</pre>

                <h4>2. Install ClamAV packages</h4>
                <pre class="clamav-install-command">dnf install clamav clamav-freshclam clamd</pre>

                <h4>3. Configure FreshClam</h4>
                <p>Open <code>/etc/freshclam.conf</code>. Ensure the <code>Example</code> directive is commented out (the line should read <code>#Example</code>). Set the database owner to the account used by the EPEL package:</p>
                <pre class="clamav-install-command">DatabaseOwner clamupdate</pre>
                <p>Ensure the database directory exists and is owned by <code>clamupdate</code>:</p>
                <pre class="clamav-install-command">install -d -o clamupdate -g clamupdate /var/lib/clamav</pre>
                <p>Download and verify the initial virus databases:</p>
                <pre class="clamav-install-command">freshclam</pre>

                <h4>4. Configure the ClamD scanner</h4>
                <p>Open <code>/etc/clamd.d/scan.conf</code>. Ensure <code>#Example</code> is commented out. Enable the local Unix socket and set its permissions (remove any duplicate active <code>LocalSocket</code> line):</p>
                <pre class="clamav-install-command">LocalSocket /run/clamd.scan/clamd.sock
LocalSocketMode 660</pre>
                <p>Keep the package's <code>User clamscan</code> setting. The default database directory is <code>/var/lib/clamav</code>. TCP listening is not required for this local Cockpit plugin.</p>

                <h4>5. Enable and start the services</h4>
                <pre class="clamav-install-command">systemctl enable --now clamav-freshclam.service
systemctl enable --now clamd@scan.service</pre>

                <h4>6. Verify the installation</h4>
                <pre class="clamav-install-command">systemctl status clamav-freshclam.service --no-pager
systemctl status clamd@scan.service --no-pager
clamdscan --ping=5
clamdscan --fdpass /etc/hostname</pre>
                <p>The daemon should respond with <code>PONG</code>, and the test file should report <code>OK</code>. Check that database files exist in <code>/var/lib/clamav</code>.</p>

                <h4>7. Load the full Console</h4>
                <p class="clamav-missing-note">After all five required executables are available, refresh your browser with <strong>Ctrl+F5</strong>. ClamAV Console will then load the full dashboard.</p>
                <p>These instructions describe the EPEL 9 package layout tested on RHEL 9.9. Other package builds may use different service names, users or configuration paths.</p>
                <details class="clamav-missing-details">
                    <summary>Installation check details</summary>
                    <p>Missing or unavailable: ${missing.map((item) => escapeHtml(item)).join(", ")}</p>
                </details>
            </section>`;
        activateTab("overview");
    }

    function escapeHtml(value) {
        return String(value).replace(/[&<>"']/g, (char) => ({
            "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
        })[char]);
    }

    document.addEventListener("DOMContentLoaded", async () => {
        setText("console-version", CONSOLE_VERSION);
        const missing = await checkClamAVInstallation();
        if (missing.length) {
            showNotInstalled(missing);
            return;
        }

        initialiseTabs();
        $("refresh-btn").addEventListener("click", fetchStatus);
        $("update-btn").addEventListener("click", manualUpdate);
        $("scan-mode").addEventListener("change", scanModeChanged);
        $("start-scan-btn").addEventListener("click", startScan);
        $("stop-scan-btn").addEventListener("click", stopScan);
        $("schedule-mode").addEventListener("change", scheduleModeChanged);
        $("save-schedule-btn").addEventListener("click", saveSchedule);
        $("add-exclusion-btn").addEventListener("click", addExclusion);
        $("exclusion-path").addEventListener("keydown", (event) => { if (event.key === "Enter") addExclusion(); });
        scanModeChanged();
        scheduleModeChanged();
        loadSchedule();
        loadExclusions();
        loadScanHistory();
        fetchStatus();
        window.setInterval(fetchStatus, POLL_INTERVAL_MS);
    });
})();