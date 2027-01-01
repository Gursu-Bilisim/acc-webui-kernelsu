// ACC Configuration Manager
document.addEventListener('DOMContentLoaded', function() {
    // Shared ACC namespace
    window.ACC = window.ACC || {};
    let accPath = (window.ACC && window.ACC.accPath) || null;

    // Enhanced command executor specifically for ACC
    async function executeAccCommand(args = [], timeout = 15000) {
        const pathsToTry = [
            accPath,
            '/data/adb/modules/acc/acc.sh',
            '/data/adb/vr25/acc/acc.sh',
            '/data/adb/ap/bin/acc',        // APatch / FolkPatch
            '/data/adb/vr25/acc/acc',
            '/data/adb/modules/acc/acc',
            '/dev/acc',
            '/data/adb/vr25/bin/acc',
            '/system/bin/acc',
            'acc' // Try PATH as last resort
        ].filter((path, index, self) => path && self.indexOf(path) === index);

        let lastError;

        for (const path of pathsToTry) {
            debugLog(`Trying ACC path: ${path} ${args.join(' ')}`, 'DEBUG');
            const res = await commandExecutor.execRaw(path, args, timeout);
            if (res.errno === 126 || res.errno === 127) {
                // not found / not executable: try the next location
                lastError = res.stderr || `exit ${res.errno}`;
                continue;
            }
            if (path !== accPath) {
                accPath = path;
                window.ACC.accPath = path;
                debugLog(`Discovered ACC at: ${path}`, 'INFO');
            }
            if (res.errno !== 0) {
                // ACC ran and refused. Trying the other paths would only repeat the same refusal.
                throw new Error((res.stderr || res.stdout).trim() || `acc exited with code ${res.errno}`);
            }
            return res.stdout;
        }

        throw new Error(`ACC not found. Last error: ${lastError}`);
    }

    // nohup+setsid keeps the daemon alive on APatch/FolkPatch after the shell closes
    function restartDaemon() {
        return commandExecutor.execRaw('su', ['-c',
            `nohup setsid ${accPath || 'acc'} -D restart >/dev/null 2>&1 &`], 10000)
            .catch(e => console.warn("Could not restart accd:", e));
    }

    // acc -s prints text values in double quotes; the quotes are not part of the value.
    function parseConfig(text) {
        const map = {};
        text.split('\n').forEach(line => {
            const m = line.match(/^\s*([a-z_]+)=(.*)$/);
            if (m) map[m[1]] = m[2].trim().replace(/^"(.*)"$/, '$1').trim();
        });
        return map;
    }

    // Settings shown in the form: [ACC property, element id, value when ACC reports none]
    const FIELDS = [
        ['pause_capacity', 'pause-capacity', ''],
        ['resume_capacity', 'resume-capacity', ''],
        ['shutdown_capacity', 'shutdown-capacity', ''],
        ['capacity_mask', 'capacity-mask', 'false'],
        ['max_charging_current', 'max-current', ''],
        ['max_charging_voltage', 'max-voltage', ''],
        ['temp_level', 'temp-level', '0'],
        ['prioritize_batt_idle_mode', 'prioritize-idle', 'true'],
        ['force_off', 'force-off', 'false'],
        ['reboot_resume', 'reboot-resume', 'false'],
        ['reset_batt_stats_on_pause', 'reset-batt-stats-on-pause', 'false'],
        ['reset_batt_stats_on_plug', 'reset-batt-stats-on-plug', 'false'],
        ['reset_batt_stats_on_unplug', 'reset-batt-stats-on-unplug', 'false'],
        ['cooldown_capacity', 'cooldown-capacity', '101'],
        ['cooldown_temp', 'cooldown-temp', '45'],
        ['cooldown_current', 'cooldown-current', ''],
        ['cooldown_charge', 'cooldown-charge', ''],
        ['cooldown_pause', 'cooldown-pause', ''],
        ['batt_status_override', 'batt-status-override', ''],
        ['idle_apps', 'idle-apps', ''],
        ['run_cmd_on_pause', 'run-cmd-on-pause', ''],
        ['apply_on_boot', 'apply-on-boot', ''],
        ['apply_on_plug', 'apply-on-plug', '']
    ];
    const LOCKED = / --$/;   // "switch on off --" = chosen by the user; without "--" ACC is in automatic mode
    let fixedSwitch = '';    // the user-chosen switch from the config, or '' for automatic
    let loadedValues = null; // form values right after loading; saving sends only what differs

    function formValues() {
        const values = {};
        FIELDS.forEach(([prop, id]) => { values[prop] = document.getElementById(id).value.trim(); });
        values.charging_switch = document.getElementById('charging-switch').value;
        return values;
    }

    // Select the configured switch, adding it if the device list does not contain it
    function showFixedSwitch() {
        const select = document.getElementById('charging-switch');
        if (fixedSwitch && ![...select.options].some(o => o.value === fixedSwitch)) {
            select.add(new Option(fixedSwitch, fixedSwitch));
        }
        select.value = fixedSwitch;
    }

    // Show settings panel when system verification is complete
    const originalVerifySystem = window.verifySystem;
    window.verifySystem = async function() {
        try {
            const result = await originalVerifySystem.apply(this, arguments);

            // If accPath wasn't set by the original verifySystem, discover it
            if (!window.ACC.accPath) {
                try {
                    const version = await commandExecutor.exec('acc', ['-v']);
                    window.ACC.accPath = 'acc';
                    debugLog(`Discovered ACC in PATH`, 'INFO');
                } catch (e) {
                    debugLog(`ACC not in PATH: ${e}`, 'DEBUG');
                }
            }

            document.getElementById('settings-panel').style.display = 'block';
            initializeConfigUI();
            return result;
        } catch (e) {
            showError(`System verification failed: ${e}`);
            logManager.error(`VerifySystem error: ${e}`);
            throw e;
        }
    };

    // Tab switching
    document.querySelectorAll('.tab-button').forEach(button => {
        button.addEventListener('click', function() {
            document.querySelectorAll('.tab-button').forEach(btn => btn.classList.remove('active'));
            document.querySelectorAll('.tab-pane').forEach(pane => pane.classList.remove('active'));

            this.classList.add('active');
            const tabId = this.getAttribute('data-tab');
            document.getElementById(tabId).classList.add('active');
        });
    });

    function profilePath(name) {
        const clean = name.trim();
        if (!/^[\p{L}\p{N} ._-]+$/u.test(clean) || clean.startsWith('.')) {
            throw new Error("use letters, digits, spaces, dots, dashes or underscores in the name");
        }
        return `/data/adb/vr25/acc-data/profiles/${clean}.conf`;
    }

    // Initialize config UI
    function initializeConfigUI() {
        document.getElementById('settings-panel').classList.add('loading');

        loadChargingSwitches().then(loadCurrentConfig).finally(() => {
            document.getElementById('settings-panel').classList.remove('loading');
        });

        document.getElementById('load-config-btn').addEventListener('click', () => {
            document.getElementById('settings-panel').classList.add('loading');
            loadCurrentConfig().finally(() => {
                document.getElementById('settings-panel').classList.remove('loading');
            });
        });

        document.getElementById('save-config-btn').addEventListener('click', () => {
            if (confirm("Are you sure you want to save these settings?")) {
                document.getElementById('settings-panel').classList.add('loading');
                saveConfig().finally(() => {
                    document.getElementById('settings-panel').classList.remove('loading');
                });
            }
        });

        document.getElementById('reset-config-btn').addEventListener('click', () => {
            if (confirm("Are you sure you want to reset all settings to defaults?")) {
                document.getElementById('settings-panel').classList.add('loading');
                resetConfig().finally(() => {
                    document.getElementById('settings-panel').classList.remove('loading');
                });
            }
        });

        document.getElementById('save-profile-btn').addEventListener('click', async () => {
            const profileName = prompt("Enter profile name:");
            if (profileName && profileName.trim()) {
                try {
                    const file = profilePath(profileName);
                    const config = await executeAccCommand(['-s']);
                    await commandExecutor.exec('sh', ['-c',
                        `mkdir -p /data/adb/vr25/acc-data/profiles && printf '%s\\n' "$1" > "$2"`, 'sh', config, file]);
                    showError(`Profile "${profileName}" saved successfully!`, 'success');
                    setTimeout(hideError, 3000);
                    logManager.info(`Profile ${profileName} saved`);
                } catch (e) {
                    showError(`Failed to save profile: ${e}`, 'error');
                    logManager.error(`Save profile error: ${e}`);
                }
            }
        });

        document.getElementById('load-profile-btn').addEventListener('click', async () => {
            const profileName = prompt("Enter profile name to load:");
            if (profileName && profileName.trim()) {
                try {
                    const profile = parseConfig(await commandExecutor.exec('cat', [profilePath(profileName)]));
                    delete profile.acc_version; // information only, not a setting
                    await executeAccCommand(['-s', ...Object.entries(profile).map(([k, v]) => `${k}=${v}`)], 30000);
                    await restartDaemon();
                    await loadCurrentConfig();
                    showError(`Profile "${profileName}" loaded successfully!`, 'success');
                    setTimeout(hideError, 3000);
                    logManager.info(`Profile ${profileName} loaded`);
                } catch (e) {
                    showError(`Failed to load profile: ${e}`, 'error');
                    logManager.error(`Load profile error: ${e}`);
                }
            }
        });

        document.getElementById('test-functionality-btn').addEventListener('click', async () => {
            if (!confirm("This will test charging control by toggling charging off then on. Continue?")) return;
            
            showError("Testing charging control...", 'info');
            try {
                await executeAccCommand(['-d']);
                await new Promise(resolve => setTimeout(resolve, 2000));
                const status1 = await executeAccCommand(['-i']);
                
                await executeAccCommand(['-e']);
                await new Promise(resolve => setTimeout(resolve, 2000));
                const status2 = await executeAccCommand(['-i']);
                
                if (status1.includes('Discharging') || status1.includes('Not charging')) {
                    showError("✅ Charging control works!", 'success');
                } else {
                    showError("⚠️ ACC test completed but results inconclusive. Check logs.", 'info');
                }
                
                setTimeout(hideError, 5000);
                logManager.info("Charging control test completed");
            } catch (e) {
                showError(`Charging control test failed: ${e}`, 'error');
                logManager.error(`Test error: ${e}`);
            }
        });
    }

    // Load current ACC configuration
    async function loadCurrentConfig() {
        try {
            const configMap = parseConfig(await executeAccCommand(['-s']));
            FIELDS.forEach(([prop, id, fallback]) => {
                document.getElementById(id).value = configMap[prop] || fallback;
            });
            const configured = configMap.charging_switch || '';
            fixedSwitch = LOCKED.test(configured) ? configured.replace(LOCKED, '') : '';
            showFixedSwitch();
            loadedValues = formValues();

            // Active Switch on the Config card, in order: the switch in use right now (.sw, only
            // set while charging is held off), the one the user fixed, the one automatic mode
            // settled on (stored in the config without the "--" mark), then a labelled guess.
            const activeEl = document.getElementById('active-switch');
            if (activeEl) {
                let live = '', guess = '';
                try {
                    const res = await commandExecutor.execRaw('sh', ['-c',
                        'cat /dev/.vr25/acc/.sw 2>/dev/null; echo @log; ' +
                        `grep -m1 -E '^\\[[di]\\] ' /data/adb/vr25/acc-data/logs/working-switches.log 2>/dev/null`], 5000);
                    const [sw, log = ''] = res.stdout.split('@log');
                    live = sw.trim().replace(/^chargingSwitch=\(?\s*|\s*\)$/g, '').replace(LOCKED, '');
                    guess = switchFromLog(log);
                } catch (e) { /* the config alone still gives an answer */ }
                activeEl.textContent = live || fixedSwitch ||
                    (configured ? `Automatic (using: ${configured})` :
                        guess ? `Automatic (likely: ${guess})` : 'Automatic');
            }

            logManager.info("Configuration loaded into UI");
        } catch (e) {
            showError(`Failed to load configuration: ${e}`);
            logManager.error(`Config load error: ${e}`);
        }
    }

    // "[d] battery/input_suspend 0 1 {mcc}" -> "battery/input_suspend 0 1"
    function switchFromLog(line) {
        return (line || '').trim().replace(/^\[[a-z]\]\s+/i, '').replace(/\s*\{[^}]*\}\s*$/, '');
    }

    // Offer the switches ACC can use now plus those that passed Test Switches, minus disabled ones
    async function loadChargingSwitches() {
        try {
            const res = await commandExecutor.execRaw('sh', ['-c',
                'cat /dev/.vr25/acc/ch-switches /data/adb/vr25/acc-data/logs/working-switches.log 2>/dev/null; ' +
                'echo @disabled; cat /data/adb/vr25/acc-data/webui-excluded-switches 2>/dev/null']);
            const [known, disabled = ''] = res.stdout.split('@disabled');
            const off = new Set(disabled.split('\n').map(l => l.trim()));
            const switches = [...new Set(known.split('\n').map(switchFromLog))]
                .filter(l => /^\S*\/\S*\s+\S+\s+\S+/.test(l) && !off.has(l)).sort();

            const select = document.getElementById('charging-switch');
            select.length = 1; // keep "Automatic"
            switches.forEach(line => select.add(new Option(line, line)));
            showFixedSwitch();
        } catch (e) {
            logManager.error(`Failed to load charging switches: ${e}`);
        }
    }

    // Send only the settings that changed, in a single acc call. ACC then checks pause and
    // resume levels together, and slow devices do not start ACC once per setting.
    async function saveConfig() {
        if (!loadedValues) {
            showError("Load the current configuration first.", 'warn');
            return;
        }
        const values = formValues();
        const changed = Object.keys(values).filter(k => values[k] !== loadedValues[k]);
        if (!changed.length) {
            showError("No changes to save.", 'info');
            return;
        }
        // the cooldown cycle is a pair
        if (changed.includes('cooldown_charge') !== changed.includes('cooldown_pause')) {
            changed.push(changed.includes('cooldown_charge') ? 'cooldown_pause' : 'cooldown_charge');
        }
        const args = changed.map(k => {
            const v = k === 'charging_switch' && values[k] ? `${values[k]} --` : values[k];
            return `${k}=${v}`;
        });
        try {
            await executeAccCommand(['-s', ...args], 30000);
            await restartDaemon();
            await loadCurrentConfig();
            showError(`Saved: ${changed.join(', ')}`, 'success');
            logManager.info(`Configuration saved: ${args.join(' ')}`);
        } catch (e) {
            const hint = /timed out/.test(String(e)) && changed.includes('max_charging_current')
                ? ' ACC waits for the charger before it can set a current limit. Plug it in and save again.' : '';
            showError(`Failed to save configuration: ${e.message || e}.${hint}`);
            logManager.error(`Config save failed (${args.join(' ')}): ${e}`);
        }
    }

    // Reset configuration to defaults
    async function resetConfig() {
        try {
            await executeAccCommand(['-s', '--reset']);
            await loadCurrentConfig();
            logManager.info("Configuration reset to defaults");
            showError("Configuration reset to defaults", 'success');
            setTimeout(hideError, 3000);

            await restartDaemon();
        } catch (e) {
            showError(`Failed to reset configuration: ${e}`);
            logManager.error(`Config reset error: ${e}`);
        }
    }

    // ---- Update channel management ----
    const CHANNEL_FILE = '/data/adb/vr25/acc-data/update-channel';
    const REPO_RAW = 'https://raw.githubusercontent.com/Gursu-Bilisim/acc-webui-kernelsu/dev';

    function channelJsonUrl(channel) {
        return channel === 'beta' ? `${REPO_RAW}/module-beta.json` : `${REPO_RAW}/module.json`;
    }

    async function loadChannelPreference() {
        try {
            const out = await commandExecutor.exec('cat', [CHANNEL_FILE]);
            const channel = (out || '').trim() === 'beta' ? 'beta' : 'stable';
            const sel = document.getElementById('update-channel-select');
            if (sel) sel.value = channel;
        } catch (e) {
            // file missing = stable default
            const sel = document.getElementById('update-channel-select');
            if (sel) sel.value = 'stable';
        }
    }

    async function applyChannel() {
        const sel = document.getElementById('update-channel-select');
        if (!sel) return;
        const channel = sel.value;
        const url = channelJsonUrl(channel);
        try {
            // persist choice
            await commandExecutor.exec('su', ['-c', `echo ${channel} > ${CHANNEL_FILE}`]);
            // rewrite updateJson line in module.prop for all known module paths
            const propPaths = [
                '/data/adb/modules/acc/module.prop',
                '/data/adb/vr25/acc/module.prop'
            ];
            for (const p of propPaths) {
                await commandExecutor.exec('su', ['-c',
                    `[ -f ${p} ] && sed -i 's|^updateJson=.*|updateJson=${url}|' ${p} || true`]);
            }
            showError(`Update channel set to ${channel}. Restart your root manager to refresh.`, 'info');
            logManager.info(`Update channel changed to ${channel} (${url})`);
        } catch (e) {
            showError(`Failed to set channel: ${e}`);
            logManager.error(`Channel change error: ${e}`);
        }
    }

    const applyChannelBtn = document.getElementById('apply-channel-btn');
    if (applyChannelBtn) {
        applyChannelBtn.addEventListener('click', applyChannel);
    }
    loadChannelPreference();
});