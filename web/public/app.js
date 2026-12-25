// API base URL
const API_URL = '';

/**
 * Write to element.innerHTML while preserving the window scroll position.
 * - Skips the write entirely when content hasn't changed (no-op on same data).
 * - When content does change, saves scrollX/scrollY before the DOM rebuild
 *   and restores them synchronously after. Because JS is single-threaded the
 *   browser cannot repaint in between, so the scroll lock is invisible to the
 *   user even when game state updates mid-poll.
 */
function setHTML(el, html) {
    if (!el || el._lastHtml === html) return; // nothing changed – skip
    const sx = window.scrollX;
    const sy = window.scrollY;
    el.innerHTML = html;
    el._lastHtml = html;
    window.scrollTo(sx, sy); // restore before browser gets a chance to repaint
}

// DOM elements
const registerForm = document.getElementById('register-form');
const defaultRegisterBtn = document.getElementById('default-register-btn');
const startForm = document.getElementById('start-form');
const gameForm = document.getElementById('game-form');
const createOfferForm = document.getElementById('create-offer-form');
const playerNameInput = document.getElementById('player-name');
const isComputerCheckbox = document.getElementById('is-computer');
const computerLevelSelect = document.getElementById('computer-level');

// Active games duration updater
setInterval(() => {
    document.querySelectorAll('.active-game-duration').forEach(el => {
        let duration = parseInt(el.getAttribute('data-duration') || '0', 10);
        // We increment it visually, actual sync happens when server updates the data attribute
        const totalSeconds = duration;
        const minutes = Math.floor(totalSeconds / 60);
        const seconds = totalSeconds % 60;
        el.textContent = `${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
        el.setAttribute('data-duration', duration + 1);
    });
}, 1000);

const durationHoursInput = document.getElementById('duration-hours');
const durationMinutesInput = document.getElementById('duration-minutes');
const gamePlayer1Select = document.getElementById('game-player1');
const gamePlayer2Select = document.getElementById('game-player2');
// const offerPlayerSelect = document.getElementById('offer-player'); // Removed
const offerTargetsSelect = document.getElementById('offer-targets');
const leaderboard = document.getElementById('leaderboard');
const openOffersDiv = document.getElementById('open-offers');
const statusBadge = document.getElementById('tournament-status');
const timerDisplay = document.getElementById('timer');
const resetBtn = document.getElementById('reset-btn');
const messageDiv = document.getElementById('message');

let statusInterval = null;
let currentPlayers = [];
let latestStatusData = { isRunning: false, remainingTime: 0, startTime: null, durationLimit: 0, players: [], offers: [] };
let latestActiveGamesCount = 0;
let wasTournamentRunning = false; // Track tournament state for end detection
let celebrationShown = false; // Prevent multiple celebrations
let openedGames = new Set(JSON.parse(sessionStorage.getItem('openedGames') || '[]')); // Track games already auto-opened for this player

// Local Storage Key
const STORAGE_KEY = 'chess_tournament_player_name';
const BROWSER_ID_KEY = 'chess_browser_id';
const TOURNAMENT_SETUP_KEY = 'tat1_saved_tournament_setup';
const VARIANT_CHECKBOX_IDS = ['freestyle', 'kungfu', 'crazyhouse', 'kingofthehill', 'atomic'];
const VARIANT_LABELS = {
    standard: 'Standard',
    freestyle: 'Chess 960',
    kungfu: 'Kung Fu',
    crazyhouse: 'Crazyhouse',
    kingofthehill: 'King of the Hill',
    atomic: 'Atomic'
};
let myPlayerName = localStorage.getItem(STORAGE_KEY);
let lastSyncedServerConfigKey = null;
let userEditedTournamentConfig = false;
let restoreBannerDismissed = false;

function loadSavedTournamentSetup() {
    try {
        const raw = localStorage.getItem(TOURNAMENT_SETUP_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        return (parsed && typeof parsed === 'object') ? parsed : null;
    } catch (e) {
        return null;
    }
}

function saveTournamentSetup(partial) {
    try {
        const existing = loadSavedTournamentSetup() || {};
        const merged = Object.assign({}, existing, partial, { savedAt: Date.now() });
        localStorage.setItem(TOURNAMENT_SETUP_KEY, JSON.stringify(merged));
    } catch (e) {
        console.warn('Could not save tournament setup:', e);
    }
}

function collectTournamentFormConfig() {
    const hours = durationHoursInput ? (parseInt(durationHoursInput.value, 10) || 0) : 0;
    const minutes = durationMinutesInput ? (parseInt(durationMinutesInput.value, 10) || 0) : 0;
    const allowVariantsEl = document.getElementById('allow-variants');
    const allowVariants = allowVariantsEl ? allowVariantsEl.checked : true;
    const allowedVariants = ['standard'];
    if (allowVariants) {
        VARIANT_CHECKBOX_IDS.forEach(v => {
            if (document.getElementById(`allow-${v}`)?.checked) {
                allowedVariants.push(v);
            }
        });
    }
    return { hours, minutes, allowVariants, allowedVariants };
}

function applyTournamentFormConfig(cfg) {
    if (!cfg || typeof cfg !== 'object') return;
    if (durationHoursInput && cfg.hours !== undefined && cfg.hours !== null && Number.isFinite(Number(cfg.hours))) {
        durationHoursInput.value = String(Math.max(0, Math.min(24, Math.floor(Number(cfg.hours)))));
    }
    if (durationMinutesInput && cfg.minutes !== undefined && cfg.minutes !== null && Number.isFinite(Number(cfg.minutes))) {
        durationMinutesInput.value = String(Math.max(0, Math.min(59, Math.floor(Number(cfg.minutes)))));
    }
    const allowVariantsEl = document.getElementById('allow-variants');
    const variantPanelEl = document.getElementById('variant-selection');
    if (cfg.allowVariants !== undefined && allowVariantsEl) {
        allowVariantsEl.checked = Boolean(cfg.allowVariants);
        if (variantPanelEl) {
            variantPanelEl.style.display = allowVariantsEl.checked ? 'block' : 'none';
        }
    }
    if (Array.isArray(cfg.allowedVariants)) {
        VARIANT_CHECKBOX_IDS.forEach(v => {
            const cb = document.getElementById(`allow-${v}`);
            if (cb) cb.checked = cfg.allowedVariants.includes(v);
        });
    }
}

const VARIANT_QUICK_INFO = {
    standard: {
        label: '♔ Standard Chess',
        summary: 'Classic turn-based chess with standard setup, clocks, castling, en passant, and checkmate rules.'
    },
    freestyle: {
        label: '♟️ Freestyle (Chess 960)',
        summary: 'Randomized mirrored back-rank setup (ID 0–959 or random). Castle by moving King onto Rook or c/g square.'
    },
    kungfu: {
        label: '⚡ Kung Fu Chess',
        summary: 'Real-time play with no turns or clocks — moved pieces enter a cooldown. Win by capturing the enemy King!'
    },
    crazyhouse: {
        label: '🏠 Crazyhouse',
        summary: 'Captured pieces join your Drop Reserve to re-drop on empty squares on your turn (no pawns on 1st/8th rank).'
    },
    kingofthehill: {
        label: '⛰️ King of the Hill',
        summary: 'Win by checkmate or moving your King onto any of the 4 green center squares (d4, d5, e4, e5).'
    },
    atomic: {
        label: '💥 Atomic Chess',
        summary: 'Captures trigger a 3×3 blast destroying adjacent non-pawns. Win by exploding the enemy King or checkmate; Kings cannot capture.'
    }
};

function syncOfferVariantControls() {
    if (!offerVariantSelect) return;
    const val = offerVariantSelect.value;
    const isKungFu = val === 'kungfu';

    if (offerStartPosInput) {
        offerStartPosInput.style.display = val === 'freestyle' ? 'block' : 'none';
    }
    if (offerCooldownInput) {
        offerCooldownInput.style.display = isKungFu ? 'block' : 'none';
    }
    if (offerTimeControl) {
        offerTimeControl.disabled = isKungFu;
        offerTimeControl.style.opacity = isKungFu ? '0.5' : '1';
    }
    if (offerIncrement) {
        offerIncrement.disabled = isKungFu;
        offerIncrement.style.opacity = isKungFu ? '0.5' : '1';
    }

    const offerVariantDesc = document.getElementById('offer-variant-desc');
    if (offerVariantDesc) {
        const info = VARIANT_QUICK_INFO[val] || VARIANT_QUICK_INFO.standard;
        const safeKey = Object.prototype.hasOwnProperty.call(VARIANT_QUICK_INFO, val) ? val : 'standard';
        offerVariantDesc.innerHTML = `<span class="offer-variant-desc-text"><strong>${info.label}:</strong> ${info.summary}</span> <button type="button" class="variant-guide-link" onclick="scrollToGeneralInfo('${safeKey}')">Full rules ↓</button>`;
    }
}

function restoreSavedFormSetup() {
    const saved = loadSavedTournamentSetup();
    if (!saved) return;

    applyTournamentFormConfig(saved);

    if (offerTimeControl && saved.offerTimeControl) {
        const hasOption = Array.from(offerTimeControl.options).some(opt => opt.value === String(saved.offerTimeControl));
        if (hasOption) offerTimeControl.value = String(saved.offerTimeControl);
    }
    if (offerIncrement && saved.offerIncrement !== undefined && saved.offerIncrement !== null) {
        offerIncrement.value = String(saved.offerIncrement);
    }
    if (offerVariantSelect && saved.offerVariant) {
        const hasOption = Array.from(offerVariantSelect.options).some(opt => opt.value === String(saved.offerVariant));
        if (hasOption) offerVariantSelect.value = String(saved.offerVariant);
    }
    if (offerStartPosInput && typeof saved.offerStartPos === 'string') {
        offerStartPosInput.value = saved.offerStartPos;
    }
    if (offerCooldownInput && saved.offerCooldown !== undefined && saved.offerCooldown !== null) {
        offerCooldownInput.value = String(saved.offerCooldown);
    }
    syncOfferVariantControls();

    const isLoggedIn = Boolean(typeof authToken !== 'undefined' && authToken && typeof authUsername !== 'undefined' && authUsername);
    if (!isLoggedIn && playerNameInput && !isComputerCheckbox.checked && !playerNameInput.value) {
        const draftName = (saved.playerNameDraft || saved.lastHumanPlayer || '').trim();
        if (draftName) playerNameInput.value = draftName;
    }
}

function formatDurationSummary(hours, minutes) {
    const h = parseInt(hours, 10) || 0;
    const m = parseInt(minutes, 10) || 0;
    if (h > 0 && m > 0) return `${h}h ${m}m`;
    if (h > 0) return `${h}h`;
    if (m > 0) return `${m}m`;
    return '0m';
}

function getSavedCandidatePlayers(data) {
    const saved = loadSavedTournamentSetup();
    const candidates = [];
    const seen = new Set();

    const addCandidate = (entry) => {
        if (!entry || !entry.name) return;
        const name = String(entry.name).trim();
        if (!name) return;
        const key = name.toLowerCase();
        if (seen.has(key)) return;
        seen.add(key);
        candidates.push({
            name,
            isComputer: Boolean(entry.isComputer),
            level: entry.isComputer ? entry.level : null
        });
    };

    if (data && Array.isArray(data.lastRoster)) {
        data.lastRoster.forEach(addCandidate);
    }

    if (saved) {
        const isLoggedIn = Boolean(typeof authToken !== 'undefined' && authToken && typeof authUsername !== 'undefined' && authUsername);
        const humanName = (isLoggedIn ? authUsername : (saved.lastHumanPlayer || '')).trim();
        if (humanName) {
            addCandidate({ name: humanName, isComputer: false, level: null });
        }
        if (Array.isArray(saved.lastComputerPlayers)) {
            saved.lastComputerPlayers.forEach(bot => {
                if (bot && bot.name) {
                    addCandidate({ name: bot.name, isComputer: true, level: bot.level });
                }
            });
        }
    }

    return candidates;
}

function updateFinishedTournamentBanner(data) {
    const banner = document.getElementById('finished-tournament-banner');
    const summaryEl = document.getElementById('finished-tournament-summary');
    if (!banner || !summaryEl) return;

    const isFinished = Boolean(
        data &&
        !data.isRunning &&
        data.startTime &&
        data.durationLimit > 0 &&
        Array.isArray(data.players) &&
        data.players.length >= 2
    );

    if (!isFinished) {
        banner.style.display = 'none';
        return;
    }

    summaryEl.textContent = `All ${data.players.length} players are still registered — start a rematch or add time without recreating anyone.`;
    banner.style.display = 'flex';
}

function updateExtendControls(data) {
    const controls = document.getElementById('extend-time-controls');
    if (!controls) return;

    const hasEnoughPlayers = Boolean(data && Array.isArray(data.players) && data.players.length >= 2);
    const isRunningOrFinished = Boolean(
        data &&
        (data.isRunning || (data.startTime && data.durationLimit > 0))
    );

    controls.style.display = (hasEnoughPlayers && isRunningOrFinished) ? 'flex' : 'none';
}

function updateRestoreSetupBanner(data) {
    const banner = document.getElementById('restore-setup-banner');
    const summaryEl = document.getElementById('restore-setup-summary');
    if (!banner || !summaryEl) return;

    const players = (data && Array.isArray(data.players)) ? data.players : [];
    const isFinishedWithPlayers = Boolean(data && !data.isRunning && data.startTime && data.durationLimit > 0 && players.length >= 2);
    if ((data && data.isRunning) || isFinishedWithPlayers || restoreBannerDismissed) {
        banner.style.display = 'none';
        return;
    }

    const candidates = getSavedCandidatePlayers(data);
    if (candidates.length === 0) {
        banner.style.display = 'none';
        return;
    }

    const existingNames = new Set(players.map(p => (p.name || '').toLowerCase()));
    const missing = candidates.filter(c => !existingNames.has(c.name.toLowerCase()));

    if (missing.length === 0) {
        banner.style.display = 'none';
        return;
    }

    const saved = loadSavedTournamentSetup();
    const parts = [];
    const previewNames = missing.slice(0, 4).map(m => m.name).join(', ');
    const moreText = missing.length > 4 ? ` +${missing.length - 4} more` : '';
    parts.push(`Restores ${missing.length} character${missing.length === 1 ? '' : 's'}: ${previewNames}${moreText}`);

    const cfg = (data && data.lastConfig) ? data.lastConfig : null;
    if (cfg && cfg.durationLimit > 0) {
        const totalMinutes = Math.max(1, Math.round(cfg.durationLimit / 60000));
        parts.push(`Duration: ${formatDurationSummary(Math.floor(totalMinutes / 60), totalMinutes % 60)}`);
    } else if (saved && (saved.hours !== undefined || saved.minutes !== undefined)) {
        parts.push(`Duration: ${formatDurationSummary(saved.hours, saved.minutes)}`);
    }

    const allowedVariants = (cfg && Array.isArray(cfg.allowedVariants))
        ? cfg.allowedVariants
        : (saved && Array.isArray(saved.allowedVariants) ? saved.allowedVariants : null);
    const allowVariants = cfg ? cfg.allowVariants : (saved ? saved.allowVariants : undefined);

    if (allowVariants === false) {
        parts.push('Standard only');
    } else if (allowedVariants && allowedVariants.length > 0) {
        const labels = allowedVariants.map(v => VARIANT_LABELS[v] || v);
        parts.push(`Variants: ${labels.join(', ')}`);
    }

    summaryEl.textContent = parts.join(' • ');
    banner.style.display = 'flex';
}

async function restorePreviousTournamentSetup() {
    const btn = document.getElementById('restore-setup-btn');
    const saved = loadSavedTournamentSetup();
    const serverHasRoster = Boolean(latestStatusData && Array.isArray(latestStatusData.lastRoster) && latestStatusData.lastRoster.length > 0);
    if (!saved && !serverHasRoster) return;

    const originalText = btn ? btn.textContent : 'Restore Previous Setup';
    if (btn) {
        btn.disabled = true;
        btn.textContent = 'Restoring...';
    }

    try {
        if (saved) applyTournamentFormConfig(saved);

        let restoredCount = 0;
        let lastError = null;
        const isLoggedIn = Boolean(typeof authToken !== 'undefined' && authToken && typeof authUsername !== 'undefined' && authUsername);

        // 1. Restore server-side lastRoster first when available
        if (serverHasRoster) {
            const res = await fetch(`${API_URL}/api/restore-roster`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' }
            });
            const data = await res.json();
            if (res.ok) {
                restoredCount += Number(data.restoredCount) || 0;
                if (data.config && data.config.durationLimit > 0) {
                    const totalMinutes = Math.max(1, Math.round(data.config.durationLimit / 60000));
                    const restoredCfg = {
                        hours: Math.floor(totalMinutes / 60),
                        minutes: totalMinutes % 60,
                        allowVariants: Boolean(data.config.allowVariants),
                        allowedVariants: Array.isArray(data.config.allowedVariants) ? data.config.allowedVariants : ['standard']
                    };
                    applyTournamentFormConfig(restoredCfg);
                    saveTournamentSetup(restoredCfg);
                }
            } else {
                lastError = data.error || 'Could not restore server roster';
            }
        }

        // 2. Check current players and register any remaining missing entries from localStorage
        let livePlayers = [];
        try {
            const statusRes = await fetch(`${API_URL}/api/status`);
            if (statusRes.ok) {
                const statusData = await statusRes.json();
                livePlayers = Array.isArray(statusData.players) ? statusData.players : [];
            }
        } catch (err) {
            livePlayers = currentPlayers || [];
        }
        const liveNames = new Set(livePlayers.map(p => (p.name || '').toLowerCase()));

        if (saved) {
            const humanToRestore = isLoggedIn ? authUsername : (saved.lastHumanPlayer || '').trim();
            if (humanToRestore && !liveNames.has(humanToRestore.toLowerCase())) {
                const headers = isLoggedIn
                    ? getAuthHeaders({ 'Content-Type': 'application/json' })
                    : { 'Content-Type': 'application/json' };
                const res = await fetch(`${API_URL}/api/register`, {
                    method: 'POST',
                    headers,
                    body: JSON.stringify({
                        name: humanToRestore,
                        isComputer: false,
                        level: null,
                        browserId: myBrowserId
                    })
                });
                const data = await res.json();
                if (res.ok) {
                    applyRenewedToken(data);
                    const finalName = data.name || humanToRestore;
                    localStorage.setItem(STORAGE_KEY, finalName);
                    myPlayerName = finalName;
                    liveNames.add(finalName.toLowerCase());
                    restoredCount++;
                } else if (res.status === 401 && (data.revoked || data.sessionNeedsRefresh)) {
                    const prevUsername = authUsername;
                    promptSessionRefresh(prevUsername, data.error || 'Please sign in to continue.');
                    return;
                } else if (data.existingPlayer) {
                    localStorage.setItem(STORAGE_KEY, data.existingPlayer);
                    myPlayerName = data.existingPlayer;
                    liveNames.add(data.existingPlayer.toLowerCase());
                } else if (!lastError) {
                    lastError = data.error || 'Could not restore player';
                }
            }

            const bots = Array.isArray(saved.lastComputerPlayers) ? saved.lastComputerPlayers : [];
            for (const bot of bots) {
                if (!bot || !bot.name || liveNames.has(bot.name.toLowerCase())) continue;
                const res = await fetch(`${API_URL}/api/register`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        name: bot.name,
                        isComputer: true,
                        level: bot.level,
                        browserId: null
                    })
                });
                const data = await res.json();
                if (res.ok || (res.status === 400 && data.alreadyRegistered)) {
                    liveNames.add(bot.name.toLowerCase());
                    if (res.ok) restoredCount++;
                } else if (!lastError) {
                    lastError = data.error || `Could not restore ${bot.name}`;
                }
            }
        }

        // 3. Re-sync myPlayerName if our human player is back on the server
        const expectedHuman = (isLoggedIn ? authUsername : (saved && saved.lastHumanPlayer ? saved.lastHumanPlayer : '')).trim();
        if (expectedHuman && liveNames.has(expectedHuman.toLowerCase())) {
            const matched = livePlayers.find(p => p.name && p.name.toLowerCase() === expectedHuman.toLowerCase());
            const finalName = matched ? matched.name : expectedHuman;
            localStorage.setItem(STORAGE_KEY, finalName);
            myPlayerName = finalName;
        }

        restoreBannerDismissed = true;
        await updateStatus();
        if (restoredCount > 0) {
            showMessage(`Restored ${restoredCount} character${restoredCount === 1 ? '' : 's'}! Click "Start Tournament" when ready.`, 'success');
        } else if (lastError) {
            showMessage(escapeHtml(lastError), 'error');
        } else {
            showMessage('All saved characters are already registered.', 'success');
        }
    } catch (error) {
        console.error('Error restoring tournament setup:', error);
        showMessage('Error restoring previous setup', 'error');
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.textContent = originalText;
        }
    }
}

async function rematchSamePlayers() {
    const cfg = collectTournamentFormConfig();
    let durationMinutes = (cfg.hours * 60) + cfg.minutes;
    let allowVariants = cfg.allowVariants;
    let allowedVariants = cfg.allowedVariants;

    if (durationMinutes <= 0) {
        const serverCfg = latestStatusData && latestStatusData.config;
        if (serverCfg && serverCfg.durationLimit > 0) {
            durationMinutes = Math.max(1, Math.round(serverCfg.durationLimit / 60000));
            allowVariants = Boolean(serverCfg.allowVariants);
            allowedVariants = Array.isArray(serverCfg.allowedVariants) ? serverCfg.allowedVariants : allowedVariants;
        } else {
            durationMinutes = 30;
        }
    }

    try {
        const response = await fetch(`${API_URL}/api/start`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                durationMinutes,
                allowVariants,
                allowedVariants
            })
        });
        const data = await response.json();
        if (response.ok) {
            celebrationShown = false;
            userEditedTournamentConfig = false;
            closeCelebration();
            showMessage(`Rematch started (${durationMinutes}m) with the same players!`, 'success');
            await updateStatus();
        } else {
            showMessage(escapeHtml(data.error || 'Could not start rematch'), 'error');
        }
    } catch (error) {
        console.error('Error starting rematch:', error);
        showMessage('Error starting rematch', 'error');
    }
}

async function extendTournamentTime(addMinutes) {
    const mins = Number(addMinutes);
    if (!Number.isFinite(mins) || mins <= 0) return;

    try {
        const response = await fetch(`${API_URL}/api/extend`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ addMinutes: mins })
        });
        const data = await response.json();
        if (response.ok) {
            celebrationShown = false;
            closeCelebration();
            showMessage(escapeHtml(data.message || `Added +${mins}m`), 'success');
            await updateStatus();
        } else {
            showMessage(escapeHtml(data.error || 'Could not extend tournament time'), 'error');
        }
    } catch (error) {
        console.error('Error extending tournament time:', error);
        showMessage('Error extending tournament time', 'error');
    }
}

// Generate or retrieve persistent browser ID
function getBrowserId() {
    let browserId = localStorage.getItem(BROWSER_ID_KEY);
    if (!browserId) {
        // Generate a UUID
        browserId = 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
            const r = Math.random() * 16 | 0;
            const v = c === 'x' ? r : (r & 0x3 | 0x8);
            return v.toString(16);
        });
        localStorage.setItem(BROWSER_ID_KEY, browserId);
    }
    return browserId;
}
const myBrowserId = getBrowserId();

// Enable/disable computer level selector
isComputerCheckbox.addEventListener('change', () => {
    computerLevelSelect.disabled = !isComputerCheckbox.checked;
    if (typeof updateAuthUI === 'function') {
        updateAuthUI();
    }
    if (typeof tutorialActive !== 'undefined' && tutorialActive) {
        syncGuidedTutorialState();
    }
});

// Calculate Elo (mirrors ComputerPlayer.js)
function getElo(level) {
    if (level === -1) return 200;  // Random moves
    if (level === -0.5) return 300;
    if (level === 0) return 400;   // Simple minimax
    if (level === 0.5) return 600;
    return 800 + (Math.max(1, Math.min(20, level)) - 1) * 120;
}

// Populate computer levels
function populateComputerLevels() {
    computerLevelSelect.innerHTML = '';

    // Add Level -1 (Random)
    const randomOption = document.createElement('option');
    randomOption.value = -1;
    randomOption.textContent = 'Level -1 (200) - Random';
    computerLevelSelect.appendChild(randomOption);

    const minusHalfOption = document.createElement('option');
    minusHalfOption.value = -0.5;
    minusHalfOption.textContent = 'Level -0.5 (300) - Two Move';
    computerLevelSelect.appendChild(minusHalfOption);

    const zeroOption = document.createElement('option');
    zeroOption.value = 0;
    zeroOption.textContent = 'Level 0 (400) - Pseudo Random';
    computerLevelSelect.appendChild(zeroOption);

    const halfOption = document.createElement('option');
    halfOption.value = 0.5;
    halfOption.textContent = 'Level 0.5 (600) - Two Move Stockfish';
    computerLevelSelect.appendChild(halfOption);

    // Add Levels 1-20
    for (let i = 1; i <= 20; i++) {
        const elo = getElo(i);
        const option = document.createElement('option');
        option.value = i;

        let label = `Level ${i} (${Math.round(elo)}) - Stockfish`;

        option.textContent = label;
        if (i === 10) option.selected = true;
        computerLevelSelect.appendChild(option);
    }
}

populateComputerLevels();

// Show message
let messageTimeout = null;
function showMessage(text, type = 'success') {
    messageDiv.innerHTML = text;
    messageDiv.className = `message ${type} show`;
    if (messageTimeout) clearTimeout(messageTimeout);
    messageTimeout = setTimeout(() => {
        messageDiv.classList.remove('show');
    }, 5000);
}

const registerFeedback = document.getElementById('register-feedback');
const authFeedback = document.getElementById('auth-feedback');

function showInlineFeedback(el, text, type = 'error') {
    if (!el) return;
    el.textContent = text;
    el.className = `inline-feedback ${type} show`;
}

function clearInlineFeedback(el) {
    if (!el) return;
    el.textContent = '';
    el.className = 'inline-feedback';
}

if (playerNameInput) {
    playerNameInput.addEventListener('input', () => {
        clearInlineFeedback(registerFeedback);
        if (!isComputerCheckbox.checked && !playerNameInput.readOnly) {
            saveTournamentSetup({ playerNameDraft: playerNameInput.value.trim() });
        }
    });
}
const authUsernameInputEl = document.getElementById('auth-username');
const authPasswordInputEl = document.getElementById('auth-password');
if (authUsernameInputEl) {
    authUsernameInputEl.addEventListener('input', () => clearInlineFeedback(authFeedback));
}
if (authPasswordInputEl) {
    authPasswordInputEl.addEventListener('input', () => clearInlineFeedback(authFeedback));
}

// BroadcastChannel for cross-tab communication
const gameChannel = new BroadcastChannel('chess_games');

// Listen for game tab close notifications
gameChannel.onmessage = (event) => {
    if (event.data.type === 'GAME_CLOSED') {
        console.log(`Game ${event.data.gameId} closed. Returning focus to tournament tab.`);
        openedGames.delete(event.data.gameId);
        sessionStorage.setItem('openedGames', JSON.stringify([...openedGames]));
        window.focus();
    }
};

// Open game window (now navigates in the same tab)
function openGameWindow(url, gameId) {
    if (gameId) {
        openedGames.add(gameId);
        sessionStorage.setItem('openedGames', JSON.stringify([...openedGames]));
    }
    if (typeof tutorialActive !== 'undefined' && tutorialActive) {
        endGuidedTutorial(true);
    }
    window.location.href = url;
    return window;
}

// Toggle variant selection panel based on Allow Variants checkbox
const allowVariantsCheckbox = document.getElementById('allow-variants');
const variantSelectionPanel = document.getElementById('variant-selection');
if (allowVariantsCheckbox && variantSelectionPanel) {
    allowVariantsCheckbox.addEventListener('change', () => {
        variantSelectionPanel.style.display = allowVariantsCheckbox.checked ? 'block' : 'none';
    });
}

// Format time
function formatTime(totalMs) {
    const hours = Math.floor(totalMs / 3600000);
    const minutes = Math.floor((totalMs % 3600000) / 60000);
    const seconds = Math.floor((totalMs % 60000) / 1000);

    const parts = [];
    if (hours > 0) parts.push(`${hours}h`);
    if (minutes > 0 || hours > 0) parts.push(`${minutes}m`);
    parts.push(`${seconds}s`);

    return parts.join(' ');
}

function formatScore(totalMs) {
    const hours = Math.floor(totalMs / 3600000);
    const minutes = Math.floor((totalMs % 3600000) / 60000);
    const seconds = Math.floor((totalMs % 60000) / 1000);

    const parts = [];
    if (hours > 0) parts.push(`${hours}h`);
    if (minutes > 0 || hours > 0) parts.push(`${minutes}m`);
    parts.push(`${seconds}s`);

    return parts.join(' ');
}

// Helper to format player name with (You)
function formatPlayerName(name) {
    return (name && myPlayerName && name.toLowerCase() === myPlayerName.toLowerCase()) ? `${name} (You)` : name;
}

// Fetch and update status
async function updateStatus() {
    try {
        const response = await fetch(`${API_URL}/api/status`);
        const data = await response.json();

        // Check if my player still exists on server (e.g. after server restart)
        if (myPlayerName) {
            const me = data.players.find(p => p.name.toLowerCase() === myPlayerName.toLowerCase());
            if (!me) {
                // Server forgot us, clear local storage so we can re-register
                console.log('Local player not found on server, clearing local storage');
                localStorage.removeItem(STORAGE_KEY);
                myPlayerName = null;
            }
        }

        // Update status badge
        if (data.isRunning) {
            statusBadge.textContent = 'Running';
            statusBadge.classList.remove('status-badge');
            statusBadge.classList.add('status-badge', 'running');
            statusBadge.style.backgroundColor = ''; // Reset inline style
            timerDisplay.textContent = formatTime(data.remainingTime);
            wasTournamentRunning = true;
            celebrationShown = false;

            // Change Start button to Update button
            const startBtn = document.querySelector('#start-form button[type="submit"]');
            if (startBtn) {
                if (startBtn.textContent !== 'Update Tournament') {
                    startBtn.textContent = 'Update Tournament';
                    startBtn.classList.remove('btn-success');
                    startBtn.classList.add('btn-primary');
                }
            }
        } else {
            // Check if tournament is Finished or just Not Started
            if (data.startTime && data.durationLimit > 0) {
                statusBadge.textContent = 'Finished';
                statusBadge.className = 'status-badge';
                statusBadge.style.backgroundColor = '#f97316'; // Orange
                timerDisplay.textContent = '00:00';
            } else {
                statusBadge.textContent = 'Not Started';
                statusBadge.classList.remove('running');
                statusBadge.style.backgroundColor = ''; // Reset
                timerDisplay.textContent = '';
            }

            // Reset Start Button
            const startBtn = document.querySelector('#start-form button[type="submit"]');
            if (startBtn) {
                startBtn.textContent = 'Start Tournament';
                startBtn.classList.add('btn-success');
                startBtn.classList.remove('btn-primary');
            }

            // Detect tournament end transition
            if (wasTournamentRunning && !celebrationShown && data.players.length >= 2) {
                console.log('[Tournament End] Showing celebration!');
                celebrationShown = true;
                wasTournamentRunning = false;
                showCelebration(data.players);
                if (typeof refreshAllTimeLeaderboard === 'function') {
                    setTimeout(refreshAllTimeLeaderboard, 1200);
                }
            }
        }

        // Sync server tournament config into form inputs (works for both Running and Finished tournaments)
        if (data.config && data.config.durationLimit > 0) {
            const configKey = `${data.config.durationLimit}|${data.config.allowVariants}|${(data.config.allowedVariants || []).join(',')}`;
            if (configKey !== lastSyncedServerConfigKey || (!userEditedTournamentConfig && lastSyncedServerConfigKey === null)) {
                const totalMinutes = Math.max(1, Math.round(data.config.durationLimit / 60000));
                const hours = Math.floor(totalMinutes / 60);
                const minutes = totalMinutes % 60;
                const syncedCfg = {
                    hours,
                    minutes,
                    allowVariants: Boolean(data.config.allowVariants),
                    allowedVariants: Array.isArray(data.config.allowedVariants) ? data.config.allowedVariants : ['standard']
                };
                applyTournamentFormConfig(syncedCfg);
                saveTournamentSetup(syncedCfg);
                lastSyncedServerConfigKey = configKey;
                userEditedTournamentConfig = false;
            }
        }

        // Snapshot active roster locally so setup can be restored after a cold-start or reset
        if (Array.isArray(data.players) && data.players.length > 0) {
            const cpuSnapshot = data.players
                .filter(p => p.isComputer)
                .map(p => ({ name: p.name, level: p.level }));
            const humanEntry = myPlayerName
                ? data.players.find(p => p.name && p.name.toLowerCase() === myPlayerName.toLowerCase() && !p.isComputer)
                : null;
            const snapshot = { lastComputerPlayers: cpuSnapshot };
            if (humanEntry) {
                snapshot.lastHumanPlayer = humanEntry.name;
            }
            saveTournamentSetup(snapshot);
        }

        // Update finished, extend, and restore banner visibility
        updateFinishedTournamentBanner(data);
        updateExtendControls(data);
        updateRestoreSetupBanner(data);

        // Update leaderboard
        if (data.players.length === 0) {
            setHTML(leaderboard, '<p class="empty-state">No players registered yet</p>');
        } else {
            const sortedPlayers = [...data.players].sort((a, b) => b.score - a.score);
            setHTML(leaderboard, sortedPlayers.map((player, index) => {
                const medal = index === 0 ? '🥇' : index === 1 ? '🥈' : index === 2 ? '🥉' : '';
                const playerType = player.isComputer ? `🤖 Level ${player.level} (${Math.round(player.elo)})` : `👤 (${Math.round(player.elo)})`;
                const displayName = formatPlayerName(player.name);
                const highlightClass = (player.name && myPlayerName && player.name.toLowerCase() === myPlayerName.toLowerCase()) ? 'highlight-me' : '';

                return `
                    <div class="player-item ${highlightClass}">
                        <span>${medal} ${displayName} ${playerType}</span>
                        <span class="player-score">${formatScore(player.score)}</span>
                    </div>
                `;
            }).join(''));
        }

        // Store players for dropdown updates
        console.log('[updateStatus] Players from server:', data.players.length, data.players.map(p => p.name));
        currentPlayers = data.players;
        latestStatusData = data;
        updatePlayerDropdowns(data.players);

        // Update active games list
        updateActiveGames();

        // Update open offers
        updateOpenOffers(data.offers || []);

        // Update Getting Started live checklist & active guided tutorial
        if (typeof updateGettingStartedChecklist === 'function') {
            updateGettingStartedChecklist();
        }
        if (typeof tutorialActive !== 'undefined' && tutorialActive) {
            syncGuidedTutorialState();
        }

    } catch (error) {
        console.error('Error updating status:', error);
    }
}

// Update player dropdowns
function updatePlayerDropdowns(players) {
    console.log('[updatePlayerDropdowns] Called with', players.length, 'players:', players.map(p => p.name));
    const player1Current = gamePlayer1Select.value;
    const player2Current = gamePlayer2Select.value;
    // const offerPlayerCurrent = offerPlayerSelect.value; // Removed

    // Preserve selected targets
    const currentTargets = Array.from(offerTargetsSelect.selectedOptions).map(opt => opt.value);

    // Helper to create options
    const createOptions = (select, currentValue, isMulti = false) => {
        if (select.getAttribute('id') === 'offer-targets') {
            select.innerHTML = '<option value="Any">Any / Open to All</option>';
        } else {
            select.innerHTML = `<option value="">${select.getAttribute('data-placeholder') || 'Select Player'}</option>`;
        }

        players.forEach(player => {
            const playerType = player.isComputer ? ` 🤖 L${player.level} (${Math.round(player.elo)})` : '';
            const option = document.createElement('option');
            option.value = player.name;
            option.textContent = formatPlayerName(player.name) + playerType;
            select.appendChild(option);
        });

        if (isMulti) {
            // Restore selection
            if (currentTargets.length > 0) {
                Array.from(select.options).forEach(opt => {
                    if (currentTargets.includes(opt.value)) opt.selected = true;
                });
            } else {
                // Default to Any if nothing selected previously (or first load)
                select.options[0].selected = true;
            }
        } else {
            if (currentValue) select.value = currentValue;
        }
    };

    // Only update if not focused to avoid interrupting user (except targets which might need refresh)
    // OR if the dropdown is effectively empty (only default option)
    const isDefault = (select) => select.options.length <= 1;

    if (document.activeElement !== gamePlayer1Select || isDefault(gamePlayer1Select)) {
        gamePlayer1Select.setAttribute('data-placeholder', 'Select Player 1 (White)');
        createOptions(gamePlayer1Select, player1Current);
    }
    if (document.activeElement !== gamePlayer2Select || isDefault(gamePlayer2Select)) {
        gamePlayer2Select.setAttribute('data-placeholder', 'Select Player 2 (Black)');
        createOptions(gamePlayer2Select, player2Current);
    }
    // offerPlayerSelect removed from DOM, no need to update

    // Always update targets list to include new players, but try to preserve selection
    // Note: This might be annoying if user is actively selecting. 
    // Ideally we check focus, but for now let's update it.
    if (document.activeElement !== offerTargetsSelect) {
        createOptions(offerTargetsSelect, null, true);
    }
}

// Update open offers list
function updateOpenOffers(offers) {
    if (offers.length === 0) {
        setHTML(openOffersDiv, '<p class="empty-state">No active offers</p>');
        return;
    }

    const newHtml = offers.map(offer => {
        const timeText = `${offer.timeControl}m${offer.increment ? '+' + offer.increment + 's' : ''}`;

        let targetText = 'Any';
        if (offer.targets && offer.targets.length > 0 && !offer.targets.includes('Any')) {
            targetText = offer.targets.map(t => formatPlayerName(t)).join(', ');
        }

        const playerDisplay = formatPlayerName(offer.player);
        const eloDisplay = offer.elo ? `(${Math.round(offer.elo)})` : '';

        // Variant badge
        const variantBadge = getVariantBadge(offer.variant);

        // Determine if we can accept
        let actionHtml = '';
        if (!myPlayerName) {
            actionHtml = '<small style="color: var(--text-muted);">Register to accept</small>';
        } else if (myPlayerName === offer.player) {
            actionHtml = '<small style="color: var(--text-muted);">Your offer</small>';
        } else {
            // Check targets
            const isTargeted = !offer.targets ||
                offer.targets.length === 0 ||
                offer.targets.includes('Any') ||
                offer.targets.includes(myPlayerName);

            if (isTargeted) {
                actionHtml = `<button class="btn btn-success" style="padding: 5px 10px; font-size: 0.9rem;" 
                        onclick="acceptOffer(${offer.id})">Accept as ${myPlayerName}</button>`;
            } else {
                actionHtml = '<small style="color: var(--text-muted);">Not targeted</small>';
            }
        }

        return `
            <div class="player-item" style="flex-wrap: wrap; gap: 10px;">
                <div style="flex: 1;">
                    <strong>${playerDisplay} ${eloDisplay}</strong> wants to play 
                    <span class="score">${timeText}</span>
                    ${variantBadge}
                    <br><small style="color: var(--text-muted);">Target: ${targetText}</small>
                </div>
                <div style="display: flex; gap: 5px; align-items: center;">
                    ${actionHtml}
                </div>
            </div>
        `;
    }).join('');
    setHTML(openOffersDiv, newHtml);
}

// Get variant badge HTML
function getVariantBadge(variant) {
    if (!variant || variant === 'standard') {
        return '';
    }

    const badges = {
        'freestyle': { text: '♟️ 960', color: '#3b82f6' },
        'kungfu': { text: '⚡ Kung Fu', color: '#ff4500' },
        'crazyhouse': { text: '🏠 Crazy', color: '#9333ea' },
        'kingofthehill': { text: '⛰️ KOTH', color: '#22c55e' },
        'atomic': { text: '💥 Atomic', color: '#dc2626' }
    };

    const badge = badges[variant] || { text: variant, color: '#666' };
    return `<span class="variant-badge" style="display: inline-block; padding: 2px 8px; border-radius: 4px; font-size: 0.75rem; font-weight: 600; background: ${badge.color}; color: white; margin-left: 5px;">${badge.text}</span>`;
}

// Accept offer handler (global scope for onclick)
window.acceptOffer = async (offerId) => {
    const playerName = myPlayerName;

    if (!playerName) {
        showMessage('Please register first', 'error');
        return;
    }
    // const playerName = select.value; // REMOVED duplicate declaration

    if (!playerName) {
        showMessage('Please select a player to accept as', 'error');
        return;
    }

    try {
        const response = await fetch(`${API_URL}/api/offers/accept`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ offerId, player2: playerName })
        });

        const data = await response.json();

        if (response.ok) {
            // Open game for acceptor (only if gameId is valid)
            if (data.gameId) {
                openGameWindow(`game.html?gameId=${data.gameId}&player=${encodeURIComponent(playerName)}`, data.gameId);
                showMessage(`Game started! Tab opened for ${playerName}`, 'success');
            } else {
                showMessage('Game created but no ID returned', 'error');
            }
            updateStatus();
        } else {
            showMessage(data.error, 'error');
        }
    } catch (error) {
        showMessage('Error accepting offer', 'error');
    }
};

// Update active games list
async function updateActiveGames() {
    try {
        const response = await fetch(`${API_URL}/api/games`);
        const data = await response.json();
        const activeGamesDiv = document.getElementById('active-games');
        latestActiveGamesCount = Array.isArray(data.games) ? data.games.length : 0;

        // Auto-open game tab for human players when their game starts
        if (myPlayerName) {
            for (const game of data.games) {
                const isMyGame = game.player1.toLowerCase() === myPlayerName.toLowerCase() ||
                    game.player2.toLowerCase() === myPlayerName.toLowerCase();

                if (isMyGame && !game.isGameOver && !openedGames.has(game.gameId)) {
                    // New game involving this player - open it in a new tab
                    console.log(`Auto-opening game ${game.gameId} for player ${myPlayerName}`);
                    openedGames.add(game.gameId);
                    sessionStorage.setItem('openedGames', JSON.stringify([...openedGames]));
                    openGameWindow(`game.html?gameId=${game.gameId}&player=${encodeURIComponent(myPlayerName)}`, game.gameId);
                }
            }
        }

        if (data.games.length === 0) {
            setHTML(activeGamesDiv, '<p class="empty-state">No games in progress</p>');
        } else {
            const newHtml = data.games.map(game => {
                const statusIcon = game.isGameOver ? '✓' : '⏱️';
                const statusText = game.isGameOver
                    ? (game.winner ? `Winner: ${formatPlayerName(game.winner)}` : 'Draw')
                    : `${formatPlayerName(game.currentPlayer)}'s turn`;

                const timeControlText = game.timeControl
                    ? `(${game.timeControl}m${game.increment ? '+' + game.increment + 's' : ''})`
                    : '';


                // Format player names
                const p1Display = formatPlayerName(game.player1) + (game.player1Elo ? ` (${Math.round(game.player1Elo)})` : '');
                const p2Display = formatPlayerName(game.player2) + (game.player2Elo ? ` (${Math.round(game.player2Elo)})` : '');

                // Highlight current player
                const p1Class = game.currentPlayer === game.player1 && !game.isGameOver ? 'style="font-weight: bold; color: var(--primary);"' : '';
                const p2Class = game.currentPlayer === game.player2 && !game.isGameOver ? 'style="font-weight: bold; color: var(--primary);"' : '';

                // Variant badge for active games
                const variantBadge = getVariantBadge(game.variant);

                const gameUrl = myPlayerName
                    ? `game.html?gameId=${encodeURIComponent(game.gameId)}&player=${encodeURIComponent(myPlayerName)}`
                    : `game.html?gameId=${encodeURIComponent(game.gameId)}`;

                return `
                    <div class="player-item" style="flex-direction: column; align-items: flex-start; gap: 0.5rem;">
                        <div style="display: flex; justify-content: space-between; width: 100%; align-items: center;">
                            <span>
                                ${statusIcon} <span ${p1Class}>${p1Display}</span> vs <span ${p2Class}>${p2Display}</span> 
                                <small style="color: var(--text-muted); margin-left: 0.5rem;">${timeControlText}</small>
                                ${variantBadge}
                            </span>
                            <span class="score">
                                <a href="${escapeHtml(gameUrl)}" data-game-id="${escapeHtml(game.gameId)}" onclick="openGameWindow(this.getAttribute('href'), this.dataset.gameId); return false;" style="color: var(--accent); text-decoration: none; cursor: pointer;">
                                    ${escapeHtml(statusText)} →
                                </a>
                            </span>
                        </div>
                        <div style="font-size: 0.9rem; color: var(--text-muted); width: 100%; display: flex; justify-content: space-between;">
                            <span>Duration: <span class="active-game-duration" id="game-duration-${game.gameId}"></span></span>
                        </div>
                    </div>
                `;
            }).join('');
            setHTML(activeGamesDiv, newHtml);

            // Update durations directly on DOM elements without triggering setHTML rebuilds
            data.games.forEach(game => {
                const el = document.getElementById(`game-duration-${game.gameId}`);
                if (el) {
                    const durationSeconds = Math.max(0, Math.floor((game.duration || 0) / 1000));
                    el.setAttribute('data-duration', durationSeconds);
                    const minutes = Math.floor(durationSeconds / 60);
                    const seconds = durationSeconds % 60;
                    const text = `${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
                    if (el.textContent !== text) {
                        el.textContent = text;
                    }
                }
            });
        }
        if (typeof updateGettingStartedChecklist === 'function') {
            updateGettingStartedChecklist();
        }
        if (typeof tutorialActive !== 'undefined' && tutorialActive) {
            syncGuidedTutorialState();
        }
    } catch (error) {
        console.error('Error updating active games:', error);
    }
}

// Register player
registerForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    clearInlineFeedback(registerFeedback);
    const name = playerNameInput.value.trim();
    const isComputer = isComputerCheckbox.checked;
    const level = isComputer ? parseFloat(computerLevelSelect.value) : null;

    // Client-side check for existing human registration on this device
    if (!isComputer && myPlayerName) {
        const msg = `You are already registered as ${myPlayerName}. Only one human player per device is allowed.`;
        showMessage(`You are already registered as <strong>${escapeHtml(myPlayerName)}</strong>. Only one human player per device is allowed.`, 'error');
        showInlineFeedback(registerFeedback, msg, 'error');
        return;
    }

    try {
        const headers = getAuthHeaders({ 'Content-Type': 'application/json' });

        const response = await fetch(`${API_URL}/api/register`, {
            method: 'POST',
            headers: headers,
            body: JSON.stringify({ name, isComputer, level, browserId: myBrowserId })
        });

        const data = await response.json();

        if (response.ok) {
            applyRenewedToken(data);
            const playerType = isComputer ? ` (Computer Level ${level})` : '';
            const okMsg = `${data.message}${playerType}`;
            showMessage(escapeHtml(okMsg), 'success');
            showInlineFeedback(registerFeedback, okMsg, 'success');

            // Save to local storage if human
            if (!isComputer) {
                const finalName = data.name || name;
                localStorage.setItem(STORAGE_KEY, finalName);
                myPlayerName = finalName;
                if (typeof tutorialActive !== 'undefined' && tutorialActive && tutorialStepIndex === 0) {
                    setTutorialStatusOverride(`✅ Registered as ${finalName}! Moving to Step 2...`, 'status-ready');
                    scheduleTutorialAutoAdvance(0, 1, 700);
                }
            }

            playerNameInput.value = '';
            isComputerCheckbox.checked = false;
            computerLevelSelect.disabled = true;
            if (typeof updateAuthUI === 'function') updateAuthUI();
            // Wait a moment for server to update before fetching status
            setTimeout(updateStatus, 300);
        } else if (response.status === 401 && (data.revoked || data.sessionNeedsRefresh)) {
            const prevUsername = authUsername;
            promptSessionRefresh(prevUsername, data.error || 'Please sign in to continue.');
            return;
        } else {
            const errMsg = data.error || 'Error registering player';
            showMessage(escapeHtml(errMsg), 'error');
            showInlineFeedback(registerFeedback, errMsg, 'error');

            // If server says this browser already has a player, restore localStorage
            if (data.existingPlayer) {
                console.log(`Server says we're already registered as ${data.existingPlayer}, restoring localStorage`);
                localStorage.setItem(STORAGE_KEY, data.existingPlayer);
                myPlayerName = data.existingPlayer;
            }
        }
    } catch (error) {
        showMessage('Error registering player', 'error');
        showInlineFeedback(registerFeedback, 'Error registering player', 'error');
    }
});

// Default register: six lowest CPU levels (-1 to 2, including -0.5 and 0.5)
const DEFAULT_CPU_LEVELS = [-1, -0.5, 0, 0.5, 1, 2];

if (defaultRegisterBtn) {
    defaultRegisterBtn.addEventListener('click', async () => {
        const originalText = defaultRegisterBtn.textContent;
        defaultRegisterBtn.disabled = true;
        defaultRegisterBtn.textContent = 'Registering...';

        let registeredCount = 0;
        let skippedCount = 0;
        const errors = [];

        try {
            for (const level of DEFAULT_CPU_LEVELS) {
                const name = `cpu ${level}`;
                try {
                    const response = await fetch(`${API_URL}/api/register`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ name, isComputer: true, level, browserId: null })
                    });

                    const data = await response.json();

                    if (response.ok) {
                        registeredCount++;
                    } else if (response.status === 400 && (data.alreadyRegistered || data.error === 'Player already exists')) {
                        skippedCount++;
                    } else {
                        errors.push(`${name}: ${data.error || 'Failed to register'}`);
                    }
                } catch (error) {
                    errors.push(`${name}: Network error`);
                }
            }

            if (registeredCount > 0) {
                const summaryParts = [
                    `Registered ${registeredCount} default CPU player${registeredCount === 1 ? '' : 's'}`
                ];
                if (skippedCount > 0) {
                    summaryParts.push(`${skippedCount} already registered`);
                }
                if (errors.length > 0) {
                    summaryParts.push(`${errors.length} failed`);
                }
                const summaryMsg = summaryParts.length > 1
                    ? `${summaryParts[0]} (${summaryParts.slice(1).join(', ')})`
                    : `${summaryParts[0]} (cpu -1 to cpu 2)`;
                const summaryType = errors.length > 0 ? 'error' : 'success';
                showMessage(escapeHtml(summaryMsg), summaryType);
                showInlineFeedback(registerFeedback, summaryMsg, summaryType);
                await updateStatus();
                if (typeof tutorialActive !== 'undefined' && tutorialActive && tutorialStepIndex === 1 && currentPlayers.length >= 2) {
                    setTutorialStatusOverride(`✅ ${currentPlayers.length} players ready! Moving to Step 3...`, 'status-ready');
                    scheduleTutorialAutoAdvance(1, 2, 800);
                }
            } else if (skippedCount === DEFAULT_CPU_LEVELS.length) {
                const msg = 'All 6 default CPU players are already registered';
                showMessage(msg, 'error');
                showInlineFeedback(registerFeedback, msg, 'error');
                await updateStatus();
                if (typeof tutorialActive !== 'undefined' && tutorialActive && tutorialStepIndex === 1 && currentPlayers.length >= 2) {
                    setTutorialStatusOverride(`✅ ${currentPlayers.length} players ready! Moving to Step 3...`, 'status-ready');
                    scheduleTutorialAutoAdvance(1, 2, 800);
                }
            } else {
                const msg = errors[0] || 'Error registering default CPU players';
                showMessage(escapeHtml(msg), 'error');
                showInlineFeedback(registerFeedback, msg, 'error');
            }
        } finally {
            defaultRegisterBtn.disabled = false;
            defaultRegisterBtn.textContent = originalText;
        }
    });
}

// Start tournament
if (startForm) {
    console.log('Start form found, attaching event listener');
    startForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        console.log('Start tournament form submitted');
        const hours = parseInt(durationHoursInput.value) || 0;
        const minutes = parseInt(durationMinutesInput.value) || 0;
        const durationMinutes = (hours * 60) + minutes;
        console.log(`Duration: ${hours}h ${minutes}m = ${durationMinutes} total minutes`);

        if (durationMinutes <= 0) {
            showMessage('Please enter a valid duration', 'error');
            return;
        }

        const allowVariants = document.getElementById('allow-variants').checked;

        // Collect specific allowed variants
        const allowedVariants = ['standard']; // Standard is always allowed
        if (allowVariants) {
            if (document.getElementById('allow-freestyle')?.checked) {
                allowedVariants.push('freestyle');
            }
            if (document.getElementById('allow-kungfu')?.checked) {
                allowedVariants.push('kungfu');
            }
            if (document.getElementById('allow-crazyhouse')?.checked) {
                allowedVariants.push('crazyhouse');
            }
            if (document.getElementById('allow-kingofthehill')?.checked) {
                allowedVariants.push('kingofthehill');
            }
            if (document.getElementById('allow-atomic')?.checked) {
                allowedVariants.push('atomic');
            }
        }

        try {
            console.log(`Sending start request: ${durationMinutes} minutes, allowedVariants: ${allowedVariants}`);
            const response = await fetch(`${API_URL}/api/start`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    durationMinutes,
                    hours,
                    minutes,
                    allowVariants,
                    allowedVariants, // Send specific allowed variants
                    update: Boolean(latestStatusData && latestStatusData.isRunning)
                })
            });
            const data = await response.json();
            console.log('Start tournament response:', data);

            if (response.ok) {
                userEditedTournamentConfig = false;
                saveTournamentSetup({ hours, minutes, allowVariants, allowedVariants });
                showMessage(data.message, 'success');
                await updateStatus();
                if (typeof tutorialActive !== 'undefined' && tutorialActive && tutorialStepIndex === 2) {
                    setTutorialStatusOverride('🎉 Tournament started! Moving to Step 4...', 'status-ready');
                    scheduleTutorialAutoAdvance(2, 3, 700);
                }
            } else {
                showMessage(data.error, 'error');
            }
        } catch (error) {
            console.error('Error starting tournament:', error);
            showMessage('Error starting tournament', 'error');
        }
    });
} else {
    console.error('Start form not found!');
}

// Toggle Freestyle position ID input and Kung Fu cooldown input visibility
const offerVariantSelect = document.getElementById('offer-variant');
const offerStartPosInput = document.getElementById('offer-start-pos');
const offerCooldownInput = document.getElementById('offer-cooldown');
const offerTimeControl = document.getElementById('offer-time-control');
const offerIncrement = document.getElementById('offer-increment');

if (offerVariantSelect) {
    offerVariantSelect.addEventListener('change', () => {
        syncOfferVariantControls();
        saveTournamentSetup({ offerVariant: offerVariantSelect.value });
    });
}

// Persist tournament setup form edits immediately
function handleTournamentConfigEdit() {
    userEditedTournamentConfig = true;
    saveTournamentSetup(collectTournamentFormConfig());
}
if (durationHoursInput) {
    durationHoursInput.addEventListener('input', handleTournamentConfigEdit);
    durationHoursInput.addEventListener('change', handleTournamentConfigEdit);
}
if (durationMinutesInput) {
    durationMinutesInput.addEventListener('input', handleTournamentConfigEdit);
    durationMinutesInput.addEventListener('change', handleTournamentConfigEdit);
}
if (allowVariantsCheckbox) {
    allowVariantsCheckbox.addEventListener('change', handleTournamentConfigEdit);
}
VARIANT_CHECKBOX_IDS.forEach(v => {
    const cb = document.getElementById(`allow-${v}`);
    if (cb) cb.addEventListener('change', handleTournamentConfigEdit);
});

// Persist game offer form selections
if (offerTimeControl) {
    offerTimeControl.addEventListener('change', () => saveTournamentSetup({ offerTimeControl: offerTimeControl.value }));
}
if (offerIncrement) {
    offerIncrement.addEventListener('input', () => saveTournamentSetup({ offerIncrement: offerIncrement.value }));
    offerIncrement.addEventListener('change', () => saveTournamentSetup({ offerIncrement: offerIncrement.value }));
}
if (offerStartPosInput) {
    offerStartPosInput.addEventListener('input', () => saveTournamentSetup({ offerStartPos: offerStartPosInput.value }));
}
if (offerCooldownInput) {
    offerCooldownInput.addEventListener('input', () => saveTournamentSetup({ offerCooldown: offerCooldownInput.value }));
    offerCooldownInput.addEventListener('change', () => saveTournamentSetup({ offerCooldown: offerCooldownInput.value }));
}

const restoreSetupBtn = document.getElementById('restore-setup-btn');
if (restoreSetupBtn) {
    restoreSetupBtn.addEventListener('click', restorePreviousTournamentSetup);
}
const rematchBtn = document.getElementById('rematch-btn');
if (rematchBtn) {
    rematchBtn.addEventListener('click', rematchSamePlayers);
}
const continue15mBtn = document.getElementById('continue-15m-btn');
if (continue15mBtn) {
    continue15mBtn.addEventListener('click', () => extendTournamentTime(15));
}
const celebrationRematchBtn = document.getElementById('celebration-rematch-btn');
if (celebrationRematchBtn) {
    celebrationRematchBtn.addEventListener('click', rematchSamePlayers);
}
const celebrationExtendBtn = document.getElementById('celebration-extend-btn');
if (celebrationExtendBtn) {
    celebrationExtendBtn.addEventListener('click', () => extendTournamentTime(15));
}
document.querySelectorAll('.extend-time-btn[data-extend-minutes]').forEach(btn => {
    btn.addEventListener('click', () => extendTournamentTime(btn.getAttribute('data-extend-minutes')));
});
const dismissRestoreSetupBtn = document.getElementById('dismiss-restore-setup-btn');
if (dismissRestoreSetupBtn) {
    dismissRestoreSetupBtn.addEventListener('click', () => {
        restoreBannerDismissed = true;
        saveTournamentSetup({ lastHumanPlayer: null, lastComputerPlayers: [] });
        const banner = document.getElementById('restore-setup-banner');
        if (banner) banner.style.display = 'none';
    });
}

// Create Game Offer
createOfferForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const player1 = myPlayerName; // Use local player name
    const timeControl = document.getElementById('offer-time-control').value;
    const increment = document.getElementById('offer-increment').value;
    const variantSelect = document.getElementById('offer-variant');
    const startPosInput = document.getElementById('offer-start-pos');
    const cooldownInput = document.getElementById('offer-cooldown');

    const variant = variantSelect ? variantSelect.value : 'standard';
    let startPos = 'random';
    let cooldown = 10; // Default 10 seconds

    if (variant === 'freestyle' && startPosInput) {
        const val = startPosInput.value.trim();
        if (val && val.toLowerCase() !== 'random') {
            startPos = val;
        }
    }

    if (variant === 'kungfu' && cooldownInput) {
        cooldown = parseInt(cooldownInput.value) || 10;
    }

    // Get selected targets
    const selectedOptions = Array.from(offerTargetsSelect.selectedOptions);
    let targets = selectedOptions.map(opt => opt.value);

    // If "Any" is selected, or nothing is selected, treat as Any
    if (targets.includes('Any') || targets.length === 0) {
        targets = ['Any'];
    }

    if (!player1) {
        showMessage('Please register first', 'error');
        return;
    }

    try {
        const response = await fetch(`${API_URL}/api/offers/create`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                player1,
                timeControl,
                increment,
                targets,
                variant,
                startPos,
                cooldown
            })
        });

        const data = await response.json();

        if (response.ok) {
            if (data.gameStarted && data.gameId) {
                // Only open tab if game actually started with valid ID
                openGameWindow(`game.html?gameId=${data.gameId}&player=${encodeURIComponent(player1)}`, data.gameId);
                showMessage(data.message, 'success');
            } else if (!data.gameStarted) {
                showMessage('Offer posted! Waiting for opponent...', 'success');
            } else {
                showMessage('Offer created', 'success');
            }
            updateStatus();
        } else {
            showMessage(data.error, 'error');
        }
    } catch (error) {
        showMessage('Error creating offer', 'error');
    }
});

// Start game (Direct)
if (gameForm) {
    gameForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const player1Name = document.getElementById('player1-name').value;
        const player2Name = document.getElementById('player2-name').value;
        const timeControl = document.getElementById('time-control').value;
        const increment = document.getElementById('increment').value;
        const isFreestyle = document.getElementById('freestyle-mode').checked;

        if (player1Name === player2Name) {
            showMessage('Players must be different', 'error');
            return;
        }

        try {
            const response = await fetch(`${API_URL}/api/game/start`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    player1: player1Name,
                    player2: player2Name,
                    timeControl: parseInt(timeControl),
                    increment: parseInt(increment),
                    variant: isFreestyle ? 'freestyle' : 'standard'
                })
            });

            const data = await response.json();

            if (response.ok && data.gameId) {
                openGameWindow(`game.html?gameId=${encodeURIComponent(data.gameId)}&player=${encodeURIComponent(player1Name)}`, data.gameId);
                const p2Link = `game.html?gameId=${encodeURIComponent(data.gameId)}&player=${encodeURIComponent(player2Name)}`;
                showMessage(`Game started! Player 1 tab opened. <a href="${p2Link}" target="_blank">Open Player 2 View</a>`, 'success');
            } else if (response.ok) {
                showMessage('Game created but no ID returned', 'error');
            } else {
                showMessage(data.error, 'error');
            }
        } catch (error) {
            showMessage('Error starting game', 'error');
        }
    });
}

// Initialize only after the page has fully loaded
// This prevents the browser from thinking the page is still loading (tab spinner)
window.addEventListener('load', () => {
    updateStatus();
    if (!statusInterval) {
        statusInterval = setInterval(updateStatus, 1000);
    }
});

// Immediately sync live tournament state when returning via browser Back button (including bfcache)
window.addEventListener('pageshow', () => {
    myPlayerName = localStorage.getItem(STORAGE_KEY);
    updateStatus();
    if (!statusInterval) {
        statusInterval = setInterval(updateStatus, 1000);
    }
});

document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
        updateStatus();
    }
});

// Reset tournament handler
if (resetBtn) {
    resetBtn.addEventListener('click', async () => {
        // Confirmation dialog to prevent accidental resets
        if (!confirm('Reset tournament? This will stop the tournament and clear all active games, scores, and registered players. (Use "Clear Scores" to keep players.)')) {
            return;
        }

        try {
            const response = await fetch(`${API_URL}/api/reset`, {
                method: 'POST'
            });
            const data = await response.json();

            if (response.ok) {
                // Keep saved roster in localStorage so players can be restored in one click
                lastSyncedServerConfigKey = null;
                userEditedTournamentConfig = false;
                restoreBannerDismissed = false;
                showMessage('Tournament reset. Click "Restore Previous Setup" anytime to bring back your players.', 'success');

                // Update status immediately
                updateStatus();
            } else {
                showMessage(data.error || 'Failed to reset tournament', 'error');
            }
        } catch (error) {
            console.error('Error resetting tournament:', error);
            showMessage('Error resetting tournament', 'error');
        }
    });
}

// Format time helper
function formatTime(ms) {
    const totalSeconds = Math.max(0, Math.floor(ms / 1000));
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
}

// Clear Scores button handler
const clearScoresBtn = document.getElementById('clear-scores-btn');
if (clearScoresBtn) {
    clearScoresBtn.addEventListener('click', async () => {
        if (!confirm('Clear all scores? This will stop the tournament but keep players registered.')) {
            return;
        }

        try {
            const response = await fetch(`${API_URL}/api/clear-scores`, {
                method: 'POST'
            });
            const data = await response.json();

            if (response.ok) {
                showMessage('Scores cleared! Players are still registered.', 'success');
                updateStatus();
            } else {
                showMessage(data.error || 'Failed to clear scores', 'error');
            }
        } catch (error) {
            console.error('Error clearing scores:', error);
            showMessage('Error clearing scores', 'error');
        }
    });
}

// ==================== Tournament End Celebration ====================

// DOM elements for celebration
const celebrationModal = document.getElementById('celebration-modal');
const celebrationResults = document.getElementById('celebration-results');
const celebrationClose = document.getElementById('celebration-close');
const confettiContainer = document.getElementById('confetti-container');

// Show celebration modal with results
function showCelebration(players) {
    if (typeof tutorialActive !== 'undefined' && tutorialActive) {
        endGuidedTutorial(true);
    }
    if (!celebrationModal || !celebrationResults) {
        console.error('Celebration modal elements not found');
        return;
    }

    // Sort players by score
    const sortedPlayers = [...players].sort((a, b) => b.score - a.score);

    if (sortedPlayers.length < 2) {
        console.log('Not enough players for celebration');
        return;
    }

    // Build result cards HTML
    let resultsHtml = '';

    // Top 3 players
    const medals = ['🥇', '🥈', '🥉'];
    const positions = ['1st Place - Champion!', '2nd Place - Runner Up', '3rd Place - Bronze'];
    const classes = ['gold', 'silver', 'bronze'];

    for (let i = 0; i < Math.min(3, sortedPlayers.length); i++) {
        const player = sortedPlayers[i];
        const playerType = player.isComputer ? '🤖' : '👤';
        resultsHtml += `
            <div class="result-card ${classes[i]}">
                <span class="result-medal">${medals[i]}</span>
                <div class="result-info">
                    <div class="result-name">${playerType} ${formatPlayerName(player.name)}</div>
                    <div class="result-position">${positions[i]}</div>
                </div>
                <span class="result-score">${formatScore(player.score)}</span>
            </div>
        `;
    }

    // Last place player (only if more than 3 players)
    if (sortedPlayers.length > 3) {
        const lastPlayer = sortedPlayers[sortedPlayers.length - 1];
        const playerType = lastPlayer.isComputer ? '🤖' : '👤';
        resultsHtml += `
            <div class="result-card last-place">
                <span class="result-medal">😢</span>
                <div class="result-info">
                    <div class="result-name">${playerType} ${formatPlayerName(lastPlayer.name)}</div>
                    <div class="result-position">Last Place - Better luck next time!</div>
                </div>
                <span class="result-score">${formatScore(lastPlayer.score)}</span>
            </div>
        `;
    }

    celebrationResults.innerHTML = resultsHtml;

    // Show modal
    celebrationModal.style.display = 'flex';
    setTimeout(() => {
        celebrationModal.classList.add('show');
    }, 10);

    // Create confetti
    createConfetti();
}

// Create confetti particles
function createConfetti() {
    if (!confettiContainer) return;

    confettiContainer.innerHTML = '';

    const colors = ['gold', 'orange', 'blue', 'green', 'pink', 'purple'];
    const shapes = ['square', 'circle', 'rect'];
    const particleCount = 100;

    for (let i = 0; i < particleCount; i++) {
        const confetti = document.createElement('div');
        confetti.className = `confetti ${colors[Math.floor(Math.random() * colors.length)]} ${shapes[Math.floor(Math.random() * shapes.length)]}`;

        // Random position and animation delay
        confetti.style.left = `${Math.random() * 100}%`;
        confetti.style.animationDelay = `${Math.random() * 2}s`;
        confetti.style.animationDuration = `${3 + Math.random() * 2}s`;

        confettiContainer.appendChild(confetti);
    }

    // Clear confetti after animation
    setTimeout(() => {
        confettiContainer.innerHTML = '';
    }, 6000);
}

// Close celebration modal
function closeCelebration() {
    if (!celebrationModal) return;

    celebrationModal.classList.remove('show');
    setTimeout(() => {
        celebrationModal.style.display = 'none';
    }, 500);
}

// Close button handler
if (celebrationClose) {
    celebrationClose.addEventListener('click', closeCelebration);
}

// Also close on backdrop click
if (celebrationModal) {
    celebrationModal.addEventListener('click', (e) => {
        if (e.target === celebrationModal) {
            closeCelebration();
        }
    });
}

// ================= Auth & Permanent Leaderboard Logic =================
let authToken = localStorage.getItem('authToken');
let authUsername = localStorage.getItem('authUsername');
let authElo = localStorage.getItem('authElo');
if (authElo === 'null' || authElo === 'undefined') authElo = null;
let authStats = null;
try {
    const rawStats = localStorage.getItem('authStats');
    if (rawStats) authStats = JSON.parse(rawStats);
} catch (e) {
    authStats = null;
}

let cachedAllTimeLeaderboard = [];

function escapeHtml(str) {
    return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function formatTournamentDuration(totalMs) {
    if (!totalMs || totalMs <= 0 || !Number.isFinite(totalMs)) return '-';
    if (totalMs < 60000) {
        return `${Math.max(1, Math.round(totalMs / 1000))}s`;
    }
    const totalMinutes = Math.round(totalMs / 60000);
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    if (hours > 0 && minutes > 0) return `${hours}h ${minutes}m`;
    if (hours > 0) return `${hours}h`;
    return `${minutes}m`;
}

function updateAuthUI() {
    const loginContainer = document.getElementById('login-form-container');
    const loggedInContainer = document.getElementById('logged-in-container');
    if (!loginContainer || !loggedInContainer) return;

    if (authToken && authUsername) {
        loginContainer.style.display = 'none';
        loggedInContainer.style.display = 'block';
        document.getElementById('logged-in-username').textContent = authUsername;
        const displayElo = authStats && typeof authStats.elo === 'number'
            ? Math.round(authStats.elo)
            : Math.round(Number(authElo) || 400);
        document.getElementById('logged-in-elo').textContent = displayElo;

        const twinsEl = document.getElementById('logged-in-twins');
        const ttimeEl = document.getElementById('logged-in-ttime');
        const wldEl = document.getElementById('logged-in-wld');
        const avgPosEl = document.getElementById('logged-in-avgpos');
        const wPosEl = document.getElementById('logged-in-wpos');
        if (twinsEl) {
            const tw = authStats ? (authStats.tournamentWins || 0) : 0;
            const tp = authStats ? (authStats.tournamentsPlayed || 0) : 0;
            twinsEl.textContent = `${tw} / ${tp}`;
        }
        if (ttimeEl) {
            ttimeEl.textContent = formatTournamentDuration(authStats ? authStats.totalTournamentTimeMs : 0);
        }
        if (wldEl) {
            const w = authStats ? (authStats.gamesWon || 0) : 0;
            const l = authStats ? (authStats.gamesLost || 0) : 0;
            const d = authStats ? (authStats.gamesDrawn || 0) : 0;
            wldEl.textContent = `${w}-${l}-${d}`;
        }
        if (avgPosEl) {
            avgPosEl.textContent = (authStats && authStats.avgEndingPosition !== null && authStats.avgEndingPosition !== undefined)
                ? authStats.avgEndingPosition.toFixed(1)
                : '-';
        }
        if (wPosEl) {
            wPosEl.textContent = (authStats && authStats.avgWeightedPosition !== null && authStats.avgWeightedPosition !== undefined)
                ? authStats.avgWeightedPosition.toFixed(1)
                : '-';
        }

        document.getElementById('account-btn').textContent = `👤 ${authUsername} (${displayElo})`;

        if (!isComputerCheckbox.checked) {
            playerNameInput.value = authUsername;
            playerNameInput.readOnly = true;
        } else {
            playerNameInput.value = '';
            playerNameInput.readOnly = false;
        }
    } else {
        loginContainer.style.display = 'block';
        loggedInContainer.style.display = 'none';
        document.getElementById('account-btn').textContent = 'Account 👤';
        playerNameInput.readOnly = false;
    }
}

function saveAuthSession(data) {
    authToken = data.token;
    authUsername = data.username;
    authElo = data.elo;
    authStats = data.stats || null;
    localStorage.setItem('authToken', authToken);
    localStorage.setItem('authUsername', authUsername);
    localStorage.setItem('authElo', authElo);
    if (authStats) localStorage.setItem('authStats', JSON.stringify(authStats));
    updateAuthUI();
}

function clearAuthSession() {
    authToken = null;
    authUsername = null;
    authElo = null;
    authStats = null;
    localStorage.removeItem('authToken');
    localStorage.removeItem('authUsername');
    localStorage.removeItem('authElo');
    localStorage.removeItem('authStats');
    playerNameInput.value = '';
    updateAuthUI();
}

function getAuthHeaders(extra = {}) {
    const headers = { ...extra };
    if (typeof authToken !== 'undefined' && authToken) {
        headers['Authorization'] = `Bearer ${authToken}`;
    }
    if (typeof authUsername !== 'undefined' && authUsername) {
        headers['X-Auth-Username'] = authUsername;
    }
    const browserId = (typeof getBrowserId === 'function')
        ? getBrowserId()
        : (typeof myBrowserId !== 'undefined' ? myBrowserId : '');
    if (browserId) {
        headers['X-Browser-Id'] = browserId;
    }
    return headers;
}

function applyRenewedToken(data) {
    if (!data) return;
    let changed = false;
    if (data.token && data.token !== authToken) {
        authToken = data.token;
        localStorage.setItem('authToken', authToken);
        changed = true;
    }
    if (data.username) {
        authUsername = data.username;
        localStorage.setItem('authUsername', authUsername);
        changed = true;
    }
    if (data.elo !== undefined && data.elo !== null) {
        authElo = data.elo;
        localStorage.setItem('authElo', authElo);
        changed = true;
    }
    if (data.stats) {
        authStats = data.stats;
        localStorage.setItem('authStats', JSON.stringify(authStats));
        changed = true;
    }
    if (changed && typeof updateAuthUI === 'function') {
        updateAuthUI();
    }
}

function promptSessionRefresh(prefillUsername, message) {
    clearAuthSession();
    const usernameInput = document.getElementById('auth-username');
    const passwordInput = document.getElementById('auth-password');
    if (usernameInput && prefillUsername) {
        usernameInput.value = prefillUsername;
    }
    const menu = document.getElementById('account-menu');
    if (menu) menu.classList.add('show');
    const msg = message || 'Please sign in once to refresh your permanent session.';
    if (typeof showMessage === 'function') {
        showMessage(escapeHtml(msg), 'error');
    }
    if (typeof authFeedback !== 'undefined' && authFeedback && typeof showInlineFeedback === 'function') {
        showInlineFeedback(authFeedback, msg, 'error');
    }
    if (passwordInput) {
        setTimeout(() => passwordInput.focus(), 50);
    }
}

async function syncCurrentAccount() {
    if (!authToken) return;
    try {
        const res = await fetch(`${API_URL}/api/me`, {
            headers: getAuthHeaders()
        });
        if (res.status === 401) {
            let errData = null;
            try { errData = await res.json(); } catch (e) { /* ignore */ }
            if (errData && errData.revoked === true) {
                clearAuthSession();
            }
            return;
        }
        if (res.ok) {
            const data = await res.json();
            if (data && data.success) {
                applyRenewedToken(data);
                updateAuthUI();
            }
        }
    } catch (err) {
        console.error('Error syncing account:', err);
    }
}

async function handleSignup() {
    clearInlineFeedback(authFeedback);
    const usernameInput = document.getElementById('auth-username');
    const passwordInput = document.getElementById('auth-password');
    const username = usernameInput.value;
    const password = passwordInput.value;

    try {
        const res = await fetch(`${API_URL}/api/signup`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username, password, browserId: getBrowserId() })
        });
        const data = await res.json();
        if (data.success) {
            clearInlineFeedback(authFeedback);
            saveAuthSession(data);
            usernameInput.value = '';
            passwordInput.value = '';
            const menu = document.getElementById('account-menu');
            if (menu) menu.classList.remove('show');
            showMessage(`Account "${escapeHtml(data.username)}" created! Shared across TAT & TAT 2.`, 'success');
            refreshAllTimeLeaderboard();
        } else {
            const errMsg = data.error || 'Signup failed';
            showMessage(escapeHtml(errMsg), 'error');
            showInlineFeedback(authFeedback, errMsg, 'error');
        }
    } catch (e) {
        console.error(e);
        showMessage('Error connecting to server', 'error');
        showInlineFeedback(authFeedback, 'Error connecting to server', 'error');
    }
}

async function handleLogin() {
    clearInlineFeedback(authFeedback);
    const usernameInput = document.getElementById('auth-username');
    const passwordInput = document.getElementById('auth-password');
    const username = usernameInput.value;
    const password = passwordInput.value;

    try {
        const res = await fetch(`${API_URL}/api/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username, password, browserId: getBrowserId() })
        });
        const data = await res.json();
        if (data.success) {
            clearInlineFeedback(authFeedback);
            saveAuthSession(data);
            usernameInput.value = '';
            passwordInput.value = '';
            const menu = document.getElementById('account-menu');
            if (menu) menu.classList.remove('show');
            showMessage(`Welcome back, ${escapeHtml(data.username)}!`, 'success');
            refreshAllTimeLeaderboard();
            updateStatus();
        } else {
            const errMsg = data.error || 'Login failed';
            showMessage(escapeHtml(errMsg), 'error');
            showInlineFeedback(authFeedback, errMsg, 'error');
        }
    } catch (e) {
        console.error(e);
        showMessage('Error connecting to server', 'error');
        showInlineFeedback(authFeedback, 'Error connecting to server', 'error');
    }
}

async function handleLogout() {
    if (authToken) {
        try {
            await fetch(`${API_URL}/api/logout`, {
                method: 'POST',
                headers: { 'Authorization': `Bearer ${authToken}` }
            });
        } catch (err) {
            console.error('Logout request failed:', err);
        }
    }
    if (myPlayerName && authUsername && myPlayerName.toLowerCase() === authUsername.toLowerCase()) {
        localStorage.removeItem(STORAGE_KEY);
        myPlayerName = null;
    }
    clearAuthSession();
    const menu = document.getElementById('account-menu');
    if (menu) menu.classList.remove('show');
    showMessage('Logged out', 'success');
    refreshAllTimeLeaderboard();
    updateStatus();
}

function sortLeaderboardEntries(entries, sortBy = 'elo') {
    const copy = [...entries];
    copy.sort((a, b) => {
        if (sortBy === 'tournamentWins') {
            if ((b.tournamentWins || 0) !== (a.tournamentWins || 0)) return (b.tournamentWins || 0) - (a.tournamentWins || 0);
            if ((b.tournamentsPlayed || 0) !== (a.tournamentsPlayed || 0)) return (b.tournamentsPlayed || 0) - (a.tournamentsPlayed || 0);
        } else if (sortBy === 'tournamentTime') {
            if ((b.totalTournamentTimeMs || 0) !== (a.totalTournamentTimeMs || 0)) return (b.totalTournamentTimeMs || 0) - (a.totalTournamentTimeMs || 0);
        } else if (sortBy === 'gamesWon') {
            if ((b.gamesWon || 0) !== (a.gamesWon || 0)) return (b.gamesWon || 0) - (a.gamesWon || 0);
        } else if (sortBy === 'avgPos') {
            const aHas = a.avgEndingPosition !== null && a.avgEndingPosition !== undefined;
            const bHas = b.avgEndingPosition !== null && b.avgEndingPosition !== undefined;
            if (aHas && !bHas) return -1;
            if (!aHas && bHas) return 1;
            if (aHas && bHas && a.avgEndingPosition !== b.avgEndingPosition) {
                return a.avgEndingPosition - b.avgEndingPosition;
            }
        } else if (sortBy === 'avgWeightedPos') {
            const aHas = a.avgWeightedPosition !== null && a.avgWeightedPosition !== undefined;
            const bHas = b.avgWeightedPosition !== null && b.avgWeightedPosition !== undefined;
            if (aHas && !bHas) return -1;
            if (!aHas && bHas) return 1;
            if (aHas && bHas && a.avgWeightedPosition !== b.avgWeightedPosition) {
                return a.avgWeightedPosition - b.avgWeightedPosition;
            }
        }
        if ((b.elo || 0) !== (a.elo || 0)) return (b.elo || 0) - (a.elo || 0);
        if ((b.tournamentWins || 0) !== (a.tournamentWins || 0)) return (b.tournamentWins || 0) - (a.tournamentWins || 0);
        if ((b.gamesWon || 0) !== (a.gamesWon || 0)) return (b.gamesWon || 0) - (a.gamesWon || 0);
        return String(a.username || '').localeCompare(String(b.username || ''));
    });
    return copy;
}

function buildLeaderboardTableHTML(entries) {
    if (!entries || entries.length === 0) {
        return '<p class="empty-state">No accounts registered yet — click Account 👤 to create one!</p>';
    }

    let html = '<table class="alltime-table"><thead><tr>' +
        '<th>#</th>' +
        '<th>Player</th>' +
        '<th class="num">Elo</th>' +
        '<th class="num" title="1st Place Wins / Tournaments Played">🏆 Wins</th>' +
        '<th class="num" title="Total Time in Tournaments">⏱️ Time</th>' +
        '<th class="num" title="Games Won - Lost - Drawn">W-L-D</th>' +
        '<th class="num" title="Average Tournament Ending Position">Avg Pos</th>' +
        '<th class="num" title="Duration-Weighted Average Tournament Ending Position">Wtd Pos</th>' +
        '</tr></thead><tbody>';

    entries.forEach((user, index) => {
        const medal = index === 0 ? '🥇 ' : index === 1 ? '🥈 ' : index === 2 ? '🥉 ' : '';
        const isMe = authUsername && user.username && user.username.toLowerCase() === authUsername.toLowerCase();
        const rowClass = isMe ? ' class="alltime-row-me"' : '';
        const youTag = isMe ? ' <span class="you-pill">You</span>' : '';
        const tWins = user.tournamentWins || 0;
        const tPlayed = user.tournamentsPlayed || 0;
        const tTimeText = formatTournamentDuration(user.totalTournamentTimeMs);
        const w = user.gamesWon || 0;
        const l = user.gamesLost || 0;
        const d = user.gamesDrawn || 0;
        const avgPosText = (user.avgEndingPosition !== null && user.avgEndingPosition !== undefined)
            ? user.avgEndingPosition.toFixed(1)
            : '-';
        const wPosText = (user.avgWeightedPosition !== null && user.avgWeightedPosition !== undefined)
            ? user.avgWeightedPosition.toFixed(1)
            : '-';

        html += `<tr${rowClass}>` +
            `<td class="rank-cell">${medal}#${index + 1}</td>` +
            `<td class="user-cell">${escapeHtml(user.username)}${youTag}</td>` +
            `<td class="num elo-cell">${Math.round(user.elo || 400)}</td>` +
            `<td class="num">${tWins} <span class="muted-sub">/ ${tPlayed}</span></td>` +
            `<td class="num">${tTimeText}</td>` +
            `<td class="num">${w}-${l}-${d}</td>` +
            `<td class="num">${avgPosText}</td>` +
            `<td class="num">${wPosText}</td>` +
            `</tr>`;
    });

    html += '</tbody></table>';
    return html;
}

function renderAllTimeLeaderboardModal() {
    const modalList = document.getElementById('leaderboard-list');
    if (!modalList) return;
    const sortSelect = document.getElementById('alltime-sort');
    const sortBy = sortSelect ? sortSelect.value : 'elo';
    const sorted = sortLeaderboardEntries(cachedAllTimeLeaderboard, sortBy);
    setHTML(modalList, buildLeaderboardTableHTML(sorted));
}

async function refreshAllTimeLeaderboard() {
    try {
        const res = await fetch(`${API_URL}/api/leaderboard`);
        if (!res.ok) return;
        const data = await res.json();
        if (!Array.isArray(data)) return;

        cachedAllTimeLeaderboard = data;
        if (authUsername) {
            const me = data.find(u => u.username && u.username.toLowerCase() === authUsername.toLowerCase());
            if (me) {
                authElo = me.elo;
                authStats = me;
                localStorage.setItem('authElo', authElo);
                localStorage.setItem('authStats', JSON.stringify(authStats));
                updateAuthUI();
            }
        }

        const modal = document.getElementById('leaderboard-modal');
        if (modal && modal.style.display === 'flex') {
            renderAllTimeLeaderboardModal();
        }
    } catch (e) {
        console.error('Error refreshing permanent leaderboard:', e);
    }
}

async function openLeaderboard() {
    const modal = document.getElementById('leaderboard-modal');
    const list = document.getElementById('leaderboard-list');
    list.innerHTML = 'Loading...';
    modal.style.display = 'flex';

    await refreshAllTimeLeaderboard();
    renderAllTimeLeaderboardModal();
}

function closeLeaderboard() {
    document.getElementById('leaderboard-modal').style.display = 'none';
}

const allTimeSortSelect = document.getElementById('alltime-sort');
if (allTimeSortSelect) {
    allTimeSortSelect.addEventListener('change', renderAllTimeLeaderboardModal);
}

updateAuthUI();
restoreSavedFormSetup();
syncCurrentAccount();
refreshAllTimeLeaderboard();
setInterval(refreshAllTimeLeaderboard, 10000);

// ================= Getting Started Guide & Interactive Guided Tutorial =================

const GS_HIDDEN_KEY = 'tat1_getting_started_hidden';
const TUTORIAL_DONE_KEY = 'tat1_tutorial_completed';

let tutorialActive = false;
let tutorialStepIndex = 0;
let tutorialAutoAdvanceTimer = null;
let tutorialRafId = null;
let tutorialPostScrollTimer = null;
let tutorialStatusOverride = null;

function isHumanRegistered() {
    if (!myPlayerName) return false;
    return currentPlayers.some(p => p.name && p.name.toLowerCase() === myPlayerName.toLowerCase());
}

function initGettingStartedVisibility() {
    const card = document.getElementById('getting-started-card');
    const restoreWrap = document.getElementById('gs-restore-wrap');
    if (!card || !restoreWrap) return;
    const isHidden = localStorage.getItem(GS_HIDDEN_KEY) === 'true';
    card.style.display = isHidden ? 'none' : '';
    restoreWrap.style.display = isHidden ? 'flex' : 'none';
}

window.dismissGettingStarted = () => {
    const card = document.getElementById('getting-started-card');
    const restoreWrap = document.getElementById('gs-restore-wrap');
    if (card) card.style.display = 'none';
    if (restoreWrap) restoreWrap.style.display = 'flex';
    localStorage.setItem(GS_HIDDEN_KEY, 'true');
};

window.restoreGettingStarted = () => {
    const card = document.getElementById('getting-started-card');
    const restoreWrap = document.getElementById('gs-restore-wrap');
    if (card) card.style.display = '';
    if (restoreWrap) restoreWrap.style.display = 'none';
    localStorage.setItem(GS_HIDDEN_KEY, 'false');
    updateGettingStartedChecklist();
    if (card) card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
};

window.focusDashboardSection = (cardId, inputSelector) => {
    const card = document.getElementById(cardId);
    if (!card) return;
    card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    card.classList.add('tutorial-pulse-focus');
    setTimeout(() => {
        if (!tutorialActive || !card.classList.contains('tutorial-spotlight')) {
            card.classList.remove('tutorial-pulse-focus');
        }
    }, 1600);
    if (inputSelector) {
        const target = card.querySelector(inputSelector);
        if (target && !target.disabled && !target.readOnly) {
            setTimeout(() => {
                try { target.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
            }, 350);
        }
    }
};

window.openHowToModal = () => {
    const modal = document.getElementById('howto-modal');
    if (modal) modal.style.display = 'flex';
};

window.closeHowToModal = () => {
    const modal = document.getElementById('howto-modal');
    if (modal) modal.style.display = 'none';
};

function setElementTextIfChanged(id, text) {
    const el = document.getElementById(id);
    if (el && el.textContent !== text) {
        el.textContent = text;
    }
}

function updateGettingStartedChecklist() {
    const step1Done = isHumanRegistered();
    const step2Done = currentPlayers.length >= 2;
    const isRunning = Boolean(latestStatusData && latestStatusData.isRunning);
    const isFinished = !isRunning && Boolean(latestStatusData && latestStatusData.startTime && latestStatusData.durationLimit > 0);
    const offersCount = (latestStatusData && Array.isArray(latestStatusData.offers)) ? latestStatusData.offers.length : 0;
    const step3Done = isRunning;
    const step4Done = isRunning && (latestActiveGamesCount > 0 || offersCount > 0);

    setElementTextIfChanged('gs-status-1', step1Done ? `✓ ${myPlayerName}` : 'To Do');
    setElementTextIfChanged('gs-status-2', step2Done ? `✓ ${currentPlayers.length} Players` : `${currentPlayers.length} / 2 Players`);
    setElementTextIfChanged('gs-status-3', step3Done ? '✓ Running' : (isFinished ? 'Finished' : 'Not Started'));
    setElementTextIfChanged(
        'gs-status-4',
        step4Done
            ? (latestActiveGamesCount > 0 ? `✓ ${latestActiveGamesCount} Active` : `✓ ${offersCount} Offer${offersCount === 1 ? '' : 's'}`)
            : 'Waiting'
    );

    const states = [step1Done, step2Done, step3Done, step4Done];
    const firstIncomplete = states.findIndex(done => !done);

    states.forEach((done, idx) => {
        const stepEl = document.getElementById(`gs-step-${idx + 1}`);
        if (!stepEl) return;
        stepEl.classList.toggle('done', done);
        stepEl.classList.toggle('current', !done && idx === firstIncomplete);
    });
}

function clearTutorialAutoAdvance() {
    if (tutorialAutoAdvanceTimer) {
        clearTimeout(tutorialAutoAdvanceTimer);
        tutorialAutoAdvanceTimer = null;
    }
    tutorialStatusOverride = null;
}

function setTutorialStatusOverride(text, cssClass = 'status-ready') {
    tutorialStatusOverride = { text, cssClass };
    const statusEl = document.getElementById('tutorial-live-status');
    if (statusEl) {
        statusEl.textContent = text;
        statusEl.className = `tutorial-live-status ${cssClass}`;
    }
}

function scheduleTutorialAutoAdvance(expectedFromStep, nextStep, delayMs = 700) {
    if (tutorialAutoAdvanceTimer) clearTimeout(tutorialAutoAdvanceTimer);
    tutorialAutoAdvanceTimer = setTimeout(() => {
        tutorialAutoAdvanceTimer = null;
        tutorialStatusOverride = null;
        if (tutorialActive && tutorialStepIndex === expectedFromStep) {
            goToTutorialStep(nextStep);
        }
    }, delayMs);
}

function clearTutorialHighlights() {
    document.querySelectorAll('.tutorial-spotlight').forEach(el => el.classList.remove('tutorial-spotlight'));
    document.querySelectorAll('.tutorial-pulse-focus').forEach(el => el.classList.remove('tutorial-pulse-focus'));
}

function getTutorialSteps() {
    const humanReg = isHumanRegistered();
    const playerCount = currentPlayers.length;
    const isRunning = Boolean(latestStatusData && latestStatusData.isRunning);
    const offers = (latestStatusData && Array.isArray(latestStatusData.offers)) ? latestStatusData.offers : [];

    const acceptableOffers = offers.filter(o => {
        if (!humanReg || o.player === myPlayerName) return false;
        return !o.targets || o.targets.length === 0 || o.targets.includes('Any') || o.targets.includes(myPlayerName);
    });
    const myPostedOffer = humanReg ? offers.find(o => o.player === myPlayerName) : null;

    return [
        {
            title: 'Register Yourself',
            spotlightIds: ['register-card'],
            focusSelectors: humanReg ? [] : (isComputerCheckbox && isComputerCheckbox.checked ? ['#is-computer'] : ['#player-name', '#register-form button[type="submit"]']),
            bodyHtml: `
                <ul>
                    <li>Enter your name in <strong>Player Name</strong>.</li>
                    <li>Keep <strong>Computer Player</strong> unchecked for yourself (we'll add AI bots in Step 2).</li>
                    <li>Click <strong>Register</strong>. Tip: log in via <strong>Account 👤</strong> to save permanent Elo across TAT &amp; TAT 2!</li>
                </ul>
            `,
            status: humanReg
                ? { text: `✅ Registered as ${myPlayerName}! Click Next Step → to add opponents.`, cls: 'status-ready' }
                : (isComputerCheckbox && isComputerCheckbox.checked
                    ? { text: '⚠️ Uncheck "Computer Player" first to register yourself as a human (we\'ll add AI bots in Step 2!).', cls: 'status-warn' }
                    : { text: '👉 Type your name in Player Name and click Register.', cls: 'status-waiting' }),
            nextLabel: humanReg ? 'Next Step →' : 'Skip (Bots Only) →',
            nextDisabled: false,
            isComplete: humanReg
        },
        {
            title: 'Add Opponents (2+ Players Needed)',
            spotlightIds: ['register-card'],
            focusSelectors: playerCount < 2 ? ['#default-register-btn', '.computer-player-row'] : [],
            bodyHtml: `
                <p>A tournament needs at least <strong>2 players</strong>. Choose any mix:</p>
                <ol>
                    <li><strong>1-Click AI Pack:</strong> Click <strong>Default Register</strong> to add 6 starter bots (<code>cpu -1</code> to <code>cpu 2</code>).</li>
                    <li><strong>Custom AI Bot:</strong> Check <strong>Computer Player</strong>, pick a difficulty (Level -1 to 20), enter a bot name, and click <strong>Register</strong>.</li>
                    <li><strong>Friends:</strong> Have friends open this page on their devices and register.</li>
                </ol>
            `,
            status: playerCount < 2
                ? { text: `⏳ ${playerCount} / 2 minimum players registered — add at least ${2 - playerCount} more!`, cls: 'status-waiting' }
                : { text: `✅ ${playerCount} players registered! Add more bots if you'd like, or click Next Step →`, cls: 'status-ready' },
            nextLabel: 'Next: Start Settings →',
            nextDisabled: playerCount < 2,
            isComplete: playerCount >= 2
        },
        {
            title: 'Configure & Start the Tournament',
            spotlightIds: ['start-card'],
            focusSelectors: isRunning ? [] : ['#duration-minutes', '#start-form button[type="submit"]'],
            bodyHtml: `
                <ol>
                    <li>Set <strong>Hours</strong> &amp; <strong>Minutes</strong> for the total tournament clock (default <strong>30 Minutes</strong> is great for multiple games).</li>
                    <li>Keep <strong>Allow Variants</strong> checked for bonus-point variants (Chess 960, Kung Fu, Crazyhouse, King of the Hill, Atomic), or uncheck any to exclude.</li>
                    <li>Click the green <strong>Start Tournament</strong> button!</li>
                </ol>
            `,
            status: isRunning
                ? { text: `🎉 Tournament is LIVE (${formatTime(latestStatusData.remainingTime)} left)! Click Next Step →`, cls: 'status-ready' }
                : { text: '👉 Click the green "Start Tournament" button when your settings look good.', cls: 'status-waiting' },
            nextLabel: 'Next: Play a Game →',
            nextDisabled: !isRunning,
            isComplete: isRunning
        },
        {
            title: 'Two Ways to Start a Game: Make or Take an Offer',
            spotlightIds: ['create-offer-card', 'open-offers-card'],
            wideTopCoach: true,
            focusSelectors: acceptableOffers.length > 0 ? ['#create-offer-form button[type="submit"]', '#open-offers .btn-success'] : ['#create-offer-form button[type="submit"]'],
            bodyHtml: `
                <p>Before your first game begins, note there are <strong>two ways</strong> games can start (either one opens your chess board automatically):</p>
                <div class="tutorial-dual-options">
                    <div class="tutorial-option-card">
                        <strong class="option-heading">✍️ Option 1: Make an Offer (Left Card ↓)</strong>
                        Pick a <strong>Time Control</strong>, <strong>Increment</strong>, <strong>Variant</strong>, and <strong>Target Players</strong> in <strong>Create Game Offer</strong>, then click <strong>Post Offer</strong> to challenge others.
                    </div>
                    <div class="tutorial-option-card">
                        <strong class="option-heading">📢 Option 2: Take an Offer (Right Card ↓)</strong>
                        Browse open challenges in <strong>Open Offers</strong> — humans get a <strong>10s priority head start</strong> before bots can accept! Click <strong>Accept as &lt;Name&gt;</strong> to jump right in.
                    </div>
                </div>
            `,
            status: (() => {
                if (myPostedOffer) {
                    return { text: '⏳ Option 1 active: Your offer is posted! Waiting for an opponent to accept (or click Next for scoring tips).', cls: 'status-ready' };
                }
                if (acceptableOffers.length > 0) {
                    return { text: `✅ Both options ready! Post a custom offer on the left, OR click "Accept as ${myPlayerName}" on ${acceptableOffers.length} open offer${acceptableOffers.length === 1 ? '' : 's'} on the right (or click Next for scoring tips first).`, cls: 'status-ready' };
                }
                if (offers.length > 0) {
                    return { text: `📢 ${offers.length} active offer${offers.length === 1 ? '' : 's'} posted — register as a human to make or take offers, or click Next for scoring tips.`, cls: 'status-waiting' };
                }
                if (isRunning) {
                    return { text: '💡 Both options unlocked! Post your own offer on the left now, or wait a couple seconds for bot offers to appear on the right.', cls: 'status-waiting' };
                }
                return { text: '👉 Once the tournament starts, use Create Game Offer (left) to make offers or Open Offers (right) to take offers.', cls: 'status-waiting' };
            })(),
            nextLabel: 'Next: Scoring & Tips →',
            nextDisabled: false,
            isComplete: isRunning && (latestActiveGamesCount > 0 || offers.length > 0)
        },
        {
            title: 'Standings, Scoring & Controls',
            spotlightIds: ['standings-card'],
            wideTopCoach: true,
            focusSelectors: [],
            bodyHtml: `
                <ul>
                    <li><strong>🏆 Time Attack Scoring:</strong> Wins earn <strong>3× game duration</strong> (plus underdog, top-opponent, duration, and variant multipliers); draws earn <strong>1×</strong>.</li>
                    <li><strong>⏱️ Beat the Clock:</strong> Play as many games as you can! At <strong>00:00</strong>, unfinished games go to whoever has more time left on their game clock.</li>
                    <li><strong>👀 Spectate &amp; Reset:</strong> Click any match in <strong>Games in Progress</strong> to spectate. Use <strong>Clear Scores</strong> (keeps players) or <strong>Reset Tournament</strong> (clears players) between tournaments.</li>
                </ul>
            `,
            status: { text: "🚀 You're ready to compete — good luck!", cls: 'status-ready' },
            nextLabel: '🎉 Finish Tutorial',
            nextDisabled: false,
            isComplete: true
        }
    ];
}

function renderTutorialDots(steps) {
    const dotsEl = document.getElementById('tutorial-step-dots');
    if (!dotsEl) return;
    dotsEl.innerHTML = steps.map((step, idx) => {
        const classes = ['tutorial-dot'];
        if (idx === tutorialStepIndex) classes.push('active');
        else if (step.isComplete) classes.push('done');
        return `<button type="button" class="${classes.join(' ')}" role="tab" aria-selected="${idx === tutorialStepIndex}" aria-label="Go to step ${idx + 1}: ${escapeHtml(step.title)}" onclick="goToTutorialStep(${idx})"></button>`;
    }).join('');
}

function renderTutorialHelperRow() {
    const helperRow = document.getElementById('tutorial-helper-row');
    if (!helperRow) return;
    const buttons = [];

    if (tutorialStepIndex === 0) {
        if (latestStatusData && latestStatusData.isRunning) {
            buttons.push(`<button type="button" class="tutorial-helper-link" onclick="goToTutorialStep(3)">Jump to Step 4 (Join a Match) →</button>`);
        } else if (isHumanRegistered() && currentPlayers.length >= 2) {
            buttons.push(`<button type="button" class="tutorial-helper-link" onclick="goToTutorialStep(2)">Jump to Step 3 (Start Tournament) →</button>`);
        }
        if (currentPlayers.length > 0 || (latestStatusData && latestStatusData.isRunning)) {
            buttons.push(`<button type="button" class="tutorial-helper-link" onclick="if(resetBtn) resetBtn.click()">Want a blank slate? Reset Tournament</button>`);
        }
    }

    const html = buttons.join('');
    if (helperRow._lastHtml !== html) {
        helperRow.innerHTML = html;
        helperRow._lastHtml = html;
    }
}

function positionTutorialCoach() {
    if (!tutorialActive) return;
    const coachEl = document.getElementById('tutorial-coach');
    if (!coachEl || coachEl.style.display === 'none') return;

    const spotlights = Array.from(document.querySelectorAll('.card.tutorial-spotlight'))
        .filter(el => el.offsetParent !== null);
    const steps = getTutorialSteps();
    const step = steps[tutorialStepIndex];

    if (window.innerWidth < 900 || spotlights.length === 0) {
        coachEl.classList.remove('coach-wide-top');
        document.body.classList.remove('tutorial-active-top');
        coachEl.classList.add('docked-mobile');
        document.body.classList.add('tutorial-active-docked');
        coachEl.style.left = '';
        coachEl.style.top = '';
        return;
    }

    if (step && step.wideTopCoach) {
        coachEl.classList.remove('docked-mobile');
        document.body.classList.remove('tutorial-active-docked');
        coachEl.classList.add('coach-wide-top');
        document.body.classList.add('tutorial-active-top');
        coachEl.style.left = '';
        coachEl.style.top = '';
        return;
    }

    // Temporarily clear docked / wide-top classes so we measure floating desktop dimensions
    coachEl.classList.remove('docked-mobile');
    coachEl.classList.remove('coach-wide-top');
    document.body.classList.remove('tutorial-active-docked');
    document.body.classList.remove('tutorial-active-top');

    const target = spotlights.reduce((acc, el) => {
        const r = el.getBoundingClientRect();
        return {
            top: Math.min(acc.top, r.top),
            left: Math.min(acc.left, r.left),
            right: Math.max(acc.right, r.right),
            bottom: Math.max(acc.bottom, r.bottom)
        };
    }, { top: Infinity, left: Infinity, right: -Infinity, bottom: -Infinity });

    const coachRect = coachEl.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const gap = 20;
    const margin = 16;
    const clamp = (val, min, max) => Math.max(min, Math.min(max, val));

    let placed = null;

    // 1. Right of target
    if (target.right + gap + coachRect.width <= vw - margin) {
        placed = {
            left: target.right + gap,
            top: clamp(target.top, margin, Math.max(margin, vh - coachRect.height - margin))
        };
    }
    // 2. Left of target
    else if (target.left - gap - coachRect.width >= margin) {
        placed = {
            left: target.left - gap - coachRect.width,
            top: clamp(target.top, margin, Math.max(margin, vh - coachRect.height - margin))
        };
    }
    // 3. Above target
    else if (target.top - gap - coachRect.height >= margin) {
        placed = {
            left: clamp(target.left, margin, Math.max(margin, vw - coachRect.width - margin)),
            top: target.top - gap - coachRect.height
        };
    }
    // 4. Below target
    else if (target.bottom + gap + coachRect.height <= vh - margin) {
        placed = {
            left: clamp(target.left, margin, Math.max(margin, vw - coachRect.width - margin)),
            top: target.bottom + gap
        };
    }

    if (placed) {
        coachEl.style.left = `${Math.round(placed.left)}px`;
        coachEl.style.top = `${Math.round(placed.top)}px`;
    } else {
        // Fallback: dock cleanly at bottom so coach never overlaps highlighted card inputs
        coachEl.classList.add('docked-mobile');
        document.body.classList.add('tutorial-active-docked');
        coachEl.style.left = '';
        coachEl.style.top = '';
    }
}

function scheduleTutorialPosition() {
    if (!tutorialActive) return;
    if (tutorialRafId) return;
    tutorialRafId = requestAnimationFrame(() => {
        tutorialRafId = null;
        positionTutorialCoach();
    });
}

function applyTutorialVisuals(step, shouldScroll = false) {
    clearTutorialHighlights();
    const firstCard = step.spotlightIds.map(id => document.getElementById(id)).find(Boolean);
    step.spotlightIds.forEach(id => {
        const el = document.getElementById(id);
        if (el) el.classList.add('tutorial-spotlight');
    });
    (step.focusSelectors || []).forEach(sel => {
        const el = document.querySelector(sel);
        if (el) el.classList.add('tutorial-pulse-focus');
    });
    if (shouldScroll && firstCard) {
        if (window.innerWidth < 900) {
            const r = firstCard.getBoundingClientRect();
            window.scrollTo({ top: Math.max(0, window.scrollY + r.top - 20), behavior: 'smooth' });
        } else if (step.wideTopCoach) {
            const coachEl = document.getElementById('tutorial-coach');
            const coachBottom = coachEl ? coachEl.getBoundingClientRect().bottom : 220;
            const desiredTop = coachBottom + 22;
            const r = firstCard.getBoundingClientRect();
            window.scrollTo({ top: Math.max(0, window.scrollY + r.top - desiredTop), behavior: 'smooth' });
        } else {
            firstCard.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
        if (tutorialPostScrollTimer) clearTimeout(tutorialPostScrollTimer);
        tutorialPostScrollTimer = setTimeout(() => {
            tutorialPostScrollTimer = null;
            positionTutorialCoach();
        }, 350);
    }
}

function syncGuidedTutorialState(options = {}) {
    if (!tutorialActive) return;
    const steps = getTutorialSteps();
    const step = steps[tutorialStepIndex];
    if (!step) return;

    setElementTextIfChanged('tutorial-step-badge', `Step ${tutorialStepIndex + 1} of ${steps.length}`);
    setElementTextIfChanged('tutorial-step-title', step.title);

    const bodyEl = document.getElementById('tutorial-step-body');
    if (bodyEl && bodyEl._lastHtml !== step.bodyHtml) {
        bodyEl.innerHTML = step.bodyHtml;
        bodyEl._lastHtml = step.bodyHtml;
    }

    const statusEl = document.getElementById('tutorial-live-status');
    if (statusEl && !tutorialStatusOverride) {
        if (statusEl.textContent !== step.status.text) {
            statusEl.textContent = step.status.text;
        }
        const desiredClass = `tutorial-live-status ${step.status.cls}`;
        if (statusEl.className !== desiredClass) {
            statusEl.className = desiredClass;
        }
    }

    renderTutorialDots(steps);
    renderTutorialHelperRow();

    const prevBtn = document.getElementById('tutorial-prev-btn');
    const nextBtn = document.getElementById('tutorial-next-btn');
    if (prevBtn) prevBtn.disabled = tutorialStepIndex === 0;
    if (nextBtn) {
        nextBtn.textContent = step.nextLabel;
        nextBtn.disabled = Boolean(step.nextDisabled);
    }

    positionTutorialCoach();
    applyTutorialVisuals(step, Boolean(options.shouldScroll));
    positionTutorialCoach();
}

window.goToTutorialStep = (index) => {
    clearTutorialAutoAdvance();
    const total = getTutorialSteps().length;
    tutorialStepIndex = Math.max(0, Math.min(total - 1, index));
    syncGuidedTutorialState({ shouldScroll: true });
};

window.startGuidedTutorial = (startIndex = 0) => {
    clearTutorialAutoAdvance();
    tutorialActive = true;
    tutorialStepIndex = Math.max(0, Math.min(getTutorialSteps().length - 1, startIndex));

    const backdrop = document.getElementById('tutorial-backdrop');
    const coach = document.getElementById('tutorial-coach');
    if (backdrop) backdrop.style.display = 'block';
    if (coach) coach.style.display = 'flex';
    document.body.classList.add('tutorial-active');

    window.addEventListener('scroll', scheduleTutorialPosition, { passive: true });
    window.addEventListener('resize', scheduleTutorialPosition, { passive: true });

    syncGuidedTutorialState({ shouldScroll: true });
};

window.nextTutorialStep = () => {
    clearTutorialAutoAdvance();
    const total = getTutorialSteps().length;
    if (tutorialStepIndex >= total - 1) {
        endGuidedTutorial(true);
        showMessage('🎉 Tutorial complete! Have fun in the tournament!', 'success');
        return;
    }
    goToTutorialStep(tutorialStepIndex + 1);
};

window.prevTutorialStep = () => {
    clearTutorialAutoAdvance();
    if (tutorialStepIndex > 0) {
        goToTutorialStep(tutorialStepIndex - 1);
    }
};

window.endGuidedTutorial = (markCompleted = false) => {
    clearTutorialAutoAdvance();
    if (tutorialPostScrollTimer) {
        clearTimeout(tutorialPostScrollTimer);
        tutorialPostScrollTimer = null;
    }
    if (tutorialRafId) {
        cancelAnimationFrame(tutorialRafId);
        tutorialRafId = null;
    }
    tutorialActive = false;
    clearTutorialHighlights();

    const backdrop = document.getElementById('tutorial-backdrop');
    const coach = document.getElementById('tutorial-coach');
    if (backdrop) backdrop.style.display = 'none';
    if (coach) {
        coach.style.display = 'none';
        coach.classList.remove('docked-mobile');
        coach.classList.remove('coach-wide-top');
    }
    document.body.classList.remove('tutorial-active-docked');
    document.body.classList.remove('tutorial-active-top');
    document.body.classList.remove('tutorial-active');

    window.removeEventListener('scroll', scheduleTutorialPosition);
    window.removeEventListener('resize', scheduleTutorialPosition);

    if (markCompleted) {
        localStorage.setItem(TUTORIAL_DONE_KEY, 'true');
    }
};

document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const howtoModal = document.getElementById('howto-modal');
    if (howtoModal && howtoModal.style.display === 'flex') {
        closeHowToModal();
    } else if (celebrationModal && celebrationModal.classList.contains('show')) {
        closeCelebration();
    } else if (tutorialActive) {
        endGuidedTutorial(false);
    }
});

const GENERAL_INFO_COLLAPSED_KEY = 'tat1_general_info_collapsed';

function setGeneralInfoCollapsed(collapsed) {
    const body = document.getElementById('general-info-body');
    const toggleBtn = document.getElementById('general-info-toggle-btn');
    if (body) {
        body.classList.toggle('collapsed', collapsed);
    }
    if (toggleBtn) {
        toggleBtn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
        toggleBtn.textContent = collapsed ? 'Expand ▼' : 'Collapse ▲';
    }
    try {
        localStorage.setItem(GENERAL_INFO_COLLAPSED_KEY, collapsed ? 'true' : 'false');
    } catch (e) { /* ignore storage errors */ }
}

function initGeneralInfoState() {
    let collapsed = false;
    try {
        collapsed = localStorage.getItem(GENERAL_INFO_COLLAPSED_KEY) === 'true';
    } catch (e) { /* ignore storage errors */ }
    setGeneralInfoCollapsed(collapsed);
}

window.toggleGeneralInfo = () => {
    const body = document.getElementById('general-info-body');
    const isCollapsed = body ? body.classList.contains('collapsed') : false;
    setGeneralInfoCollapsed(!isCollapsed);
};

window.scrollToGeneralInfo = (variantKey) => {
    const section = document.getElementById('general-info-card');
    if (!section) return;
    setGeneralInfoCollapsed(false);

    const variantCard = variantKey ? document.getElementById(`variant-info-${variantKey}`) : null;
    if (variantCard) {
        variantCard.scrollIntoView({ behavior: 'smooth', block: 'center' });
        variantCard.classList.remove('variant-card-highlight');
        void variantCard.offsetWidth;
        variantCard.classList.add('variant-card-highlight');
        setTimeout(() => {
            variantCard.classList.remove('variant-card-highlight');
        }, 1800);
    } else {
        section.scrollIntoView({ behavior: 'smooth', block: 'start' });
        section.classList.remove('tutorial-pulse-focus');
        void section.offsetWidth;
        section.classList.add('tutorial-pulse-focus');
        setTimeout(() => {
            if (!tutorialActive || !section.classList.contains('tutorial-spotlight')) {
                section.classList.remove('tutorial-pulse-focus');
            }
        }, 1800);
    }
};

initGettingStartedVisibility();
initGeneralInfoState();
syncOfferVariantControls();
updateGettingStartedChecklist();
