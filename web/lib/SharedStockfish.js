/**
 * SharedStockfish - Single shared, serialized multi-variant UCI worker.
 *
 * Uses a single instance of web/lib/stockfish_worker.js (Stockfish 2019-08-15
 * Multi-Variant), which natively supports chess, Chess960, atomic, crazyhouse
 * (including pocket FENs and drops), and kingofthehill at ~175-190 MB RSS total
 * instead of spawning a separate worker per CPU player (or ~372 MB/worker for
 * Fairy-Stockfish NNUE WASM, which OOMs Render's 512 MB free tier).
 */
const { Worker } = require('worker_threads');
const path = require('path');

class SharedStockfish {
    constructor() {
        this.workerPath = path.join(__dirname, 'stockfish_worker.js');
        this.worker = null;
        this.isReady = false;
        this.uciReceived = false;
        this.isShuttingDown = false;
        this.uciRetryInterval = null;
        this.heartbeatInterval = null;
        this.lastHeartbeat = Date.now();

        this.queue = [];
        this.activeTask = null;

        // Tracked worker UCI options so we only send changes
        this.currentUciVariant = 'chess';
        this.currentChess960 = false;
        this.currentSkill = 20;
        this.currentMultiPv = 1;
    }

    _resetTrackedOptions() {
        this.currentUciVariant = 'chess';
        this.currentChess960 = false;
        this.currentSkill = 20;
        this.currentMultiPv = 1;
    }

    _clearHandshakeTimers() {
        if (this.uciRetryInterval) {
            clearInterval(this.uciRetryInterval);
            this.uciRetryInterval = null;
        }
        if (this.heartbeatInterval) {
            clearInterval(this.heartbeatInterval);
            this.heartbeatInterval = null;
        }
    }

    _clearTaskTimers(task) {
        if (!task) return;
        if (task.safetyTimer) {
            clearTimeout(task.safetyTimer);
            task.safetyTimer = null;
        }
        if (task.hardKillTimer) {
            clearTimeout(task.hardKillTimer);
            task.hardKillTimer = null;
        }
        if (task.cancelFallbackTimer) {
            clearTimeout(task.cancelFallbackTimer);
            task.cancelFallbackTimer = null;
        }
    }

    ensureStarted() {
        if (this.isShuttingDown) return;
        if (this.worker) return;

        this.isReady = false;
        this.uciReceived = false;
        this._resetTrackedOptions();
        this.lastHeartbeat = Date.now();

        console.log('[SHARED_SF] Starting single shared multi-variant Stockfish worker...');
        const worker = new Worker(this.workerPath);
        this.worker = worker;

        worker.on('message', (msg) => {
            if (this.worker !== worker) return;
            this._handleMessage(msg);
        });

        worker.on('error', (err) => {
            if (this.worker !== worker) return;
            console.error('[SHARED_SF] Worker error:', err.message);
            this._handleWorkerFailure('worker_error');
        });

        worker.on('exit', (code) => {
            if (this.worker !== worker) return;
            if (!this.isShuttingDown) {
                console.error(`[SHARED_SF] Worker exited unexpectedly with code ${code}`);
                this._handleWorkerFailure(`exit_${code}`);
            }
        });

        this.heartbeatInterval = setInterval(() => {
            if (this.isShuttingDown || !this.worker) return;
            const elapsed = Date.now() - this.lastHeartbeat;
            if (elapsed > 35000 && (this.activeTask || this.queue.length > 0)) {
                console.error(`[SHARED_SF] Worker heartbeat stale (${elapsed}ms) — restarting worker`);
                this._restartWorker('heartbeat_timeout');
            }
        }, 10000);
        if (this.heartbeatInterval.unref) this.heartbeatInterval.unref();

        if (!this.activeTask && this.queue.length === 0) {
            try { worker.unref(); } catch (e) { /* ignore */ }
        }
    }

    _handleWorkerFailure(reason) {
        this._clearHandshakeTimers();
        const deadWorker = this.worker;
        this.worker = null;
        this.isReady = false;
        this.uciReceived = false;
        this._resetTrackedOptions();

        if (deadWorker) {
            try { deadWorker.terminate(); } catch (e) { /* ignore */ }
        }

        const failedTask = this.activeTask;
        this.activeTask = null;
        if (failedTask) {
            this._clearTaskTimers(failedTask);
            if (!failedTask.cancelled && typeof failedTask.callback === 'function') {
                try {
                    failedTask.callback({ move: null, evaluation: 0, wdl: null, error: reason });
                } catch (e) {
                    console.error('[SHARED_SF] Error in task failure callback:', e);
                }
            }
        }

        // Only respawn immediately if there is pending work; otherwise stay lazy
        if (!this.isShuttingDown && this.queue.length > 0) {
            this.ensureStarted();
        }
    }

    _restartWorker(reason) {
        const oldWorker = this.worker;
        this._clearHandshakeTimers();
        this.worker = null;
        this.isReady = false;
        this.uciReceived = false;
        this._resetTrackedOptions();

        if (oldWorker) {
            try { oldWorker.terminate(); } catch (e) { /* ignore */ }
        }

        const failedTask = this.activeTask;
        this.activeTask = null;
        if (failedTask) {
            this._clearTaskTimers(failedTask);
            if (!failedTask.cancelled && typeof failedTask.callback === 'function') {
                try {
                    failedTask.callback({ move: null, evaluation: 0, wdl: null, error: reason });
                } catch (e) {
                    console.error('[SHARED_SF] Error in restart failure callback:', e);
                }
            }
        }

        if (!this.isShuttingDown && this.queue.length > 0) {
            this.ensureStarted();
        }
    }

    sendCommand(cmd) {
        if (this.worker) {
            try {
                this.worker.postMessage(cmd);
            } catch (err) {
                console.error('[SHARED_SF] postMessage error:', err.message);
            }
        }
    }

    _handleMessage(msg) {
        if (!msg) return;
        this.lastHeartbeat = Date.now();

        if (msg.type === 'ready') {
            this.uciReceived = false;
            this.sendCommand('uci');
            if (this.uciRetryInterval) clearInterval(this.uciRetryInterval);
            this.uciRetryInterval = setInterval(() => {
                if (!this.uciReceived && !this.isShuttingDown && this.worker) {
                    this.sendCommand('uci');
                } else if (this.uciRetryInterval) {
                    clearInterval(this.uciRetryInterval);
                    this.uciRetryInterval = null;
                }
            }, 500);
            if (this.uciRetryInterval.unref) this.uciRetryInterval.unref();
        } else if (msg.type === 'heartbeat') {
            this.lastHeartbeat = Date.now();
        } else if (msg.type === 'stockfish') {
            this._handleStockfishOutput(msg.data);
        } else if (msg.type === 'error') {
            console.error('[SHARED_SF] Worker reported error:', msg.message);
            this._handleWorkerFailure('worker_load_error');
        }
    }

    _handleStockfishOutput(text) {
        if (!text || typeof text !== 'string') return;
        const trimmed = text.trim();

        if (trimmed === 'uciok') {
            if (this.uciRetryInterval) {
                clearInterval(this.uciRetryInterval);
                this.uciRetryInterval = null;
            }
            if (this.uciReceived) return;
            this.uciReceived = true;
            this.sendCommand('isready');
            return;
        }

        if (trimmed === 'readyok') {
            if (!this.isReady) {
                this.isReady = true;
                this._resetTrackedOptions();
                console.log('[SHARED_SF] Shared multi-variant Stockfish ready');
                this._pumpQueue();
                return;
            }

            if (this.activeTask && this.activeTask.phase === 'configuring') {
                const task = this.activeTask;
                this._clearTaskTimers(task);
                if (task.cancelled) {
                    this.activeTask = null;
                    this._pumpQueue();
                    return;
                }
                this._beginSearch(task);
            }
            return;
        }

        const task = this.activeTask;
        if (!task || task.phase !== 'searching') return;

        // Parse evaluation
        if (text.startsWith('info') && text.includes('score cp')) {
            const match = text.match(/score cp (-?\d+)/);
            if (match) task.lastEvaluation = parseInt(match[1], 10);
        }

        if (text.startsWith('info') && text.includes('score mate')) {
            const match = text.match(/score mate (-?\d+)/);
            if (match) {
                task.lastEvaluation = parseInt(match[1], 10) > 0 ? 10000 : -10000;
            }
        }

        // Parse WDL (only set if engine actually emits it)
        if (text.startsWith('info') && text.includes(' wdl ')) {
            const match = text.match(/ wdl (\d+) (\d+) (\d+)/);
            if (match) {
                task.lastWdl = {
                    w: parseInt(match[1], 10),
                    d: parseInt(match[2], 10),
                    l: parseInt(match[3], 10)
                };
            }
        }

        // Level 0 MultiPV tracking
        if (task.level === 0 && text.startsWith('info') && text.includes('multipv')) {
            const pvMatch = text.match(/ pv (\w+)/);
            let evalScore = 0;
            const cpMatch = text.match(/score cp (-?\d+)/);
            if (cpMatch) evalScore = parseInt(cpMatch[1], 10);
            const mateMatch = text.match(/score mate (-?\d+)/);
            if (mateMatch) {
                const mateIn = parseInt(mateMatch[1], 10);
                evalScore = mateIn > 0 ? 10000 - mateIn : -10000 - mateIn;
            }
            if (pvMatch) {
                const move = pvMatch[1];
                const existing = task.multiPvEvals.find(m => m.move === move);
                if (existing) {
                    existing.eval = evalScore;
                } else {
                    task.multiPvEvals.push({ move, eval: evalScore });
                }
            }
        }

        // Early stop on PV stability for level > 0.5
        if (!task.cancelled && !task.stopSent && task.level > 0.5 && text.startsWith('info') && text.includes(' pv ')) {
            const pvMatch = text.match(/ pv (\w+)/);
            if (pvMatch) {
                const currentMove = pvMatch[1];
                const now = Date.now();

                if (task.currentPvMove && task.pvLastUpdate) {
                    const elapsed = now - task.pvLastUpdate;
                    const prevTime = task.moveTimeAccumulator.get(task.currentPvMove) || 0;
                    task.moveTimeAccumulator.set(task.currentPvMove, prevTime + elapsed);
                }

                task.currentPvMove = currentMove;
                task.pvLastUpdate = now;

                const accumulatedTime = task.moveTimeAccumulator.get(currentMove) || 0;
                const requiredTime = task.consistencyTime * 5;

                if (accumulatedTime >= requiredTime) {
                    task.stopSent = true;
                    this.sendCommand('stop');
                } else if (currentMove === task.lastPvMove) {
                    const stableDuration = now - task.pvStableSince;
                    if (stableDuration >= task.consistencyTime) {
                        task.stopSent = true;
                        this.sendCommand('stop');
                    }
                } else {
                    task.lastPvMove = currentMove;
                    task.pvStableSince = now;
                }
            }
        }

        // Search complete
        if (text.startsWith('bestmove')) {
            this._clearTaskTimers(task);
            const parts = trimmed.split(/\s+/);
            let move = parts[1];

            if (task.level === 0) {
                if (task.multiPvEvals && task.multiPvEvals.length > 0) {
                    const chosen = this._pickLevelZeroMove(task.multiPvEvals);
                    if (chosen) {
                        move = chosen.move;
                        task.lastEvaluation = chosen.eval;
                    }
                }
                this.currentMultiPv = 1;
                this.sendCommand('setoption name MultiPV value 1');
            }

            const callback = task.callback;
            const cancelled = task.cancelled;
            const evaluation = task.lastEvaluation;
            const wdl = task.lastWdl;

            this.activeTask = null;

            if (!cancelled && typeof callback === 'function') {
                try {
                    callback({ move, evaluation, wdl });
                } catch (e) {
                    console.error('[SHARED_SF] Error in bestmove callback:', e);
                }
            }

            this._pumpQueue();
        }
    }

    _pickLevelZeroMove(multiPvEvals) {
        const buckets = {
            mate: [],
            high: [],
            medium: [],
            low: [],
            balanced: [],
            negative: []
        };
        for (const m of multiPvEvals) {
            const val = m.eval;
            if (val >= 9000 || val <= -9000) buckets.mate.push(m);
            else if (val >= 200) buckets.high.push(m);
            else if (val >= 100) buckets.medium.push(m);
            else if (val >= 50) buckets.low.push(m);
            else if (val >= 0) buckets.balanced.push(m);
            else buckets.negative.push(m);
        }
        const candidateBuckets = [];
        if (buckets.balanced.length > 0) candidateBuckets.push(buckets.balanced);
        if (buckets.low.length > 0) candidateBuckets.push(buckets.low);
        if (buckets.medium.length > 0) candidateBuckets.push(buckets.medium);
        if (buckets.high.length > 0) candidateBuckets.push(buckets.high);
        if (buckets.mate.length > 0) candidateBuckets.push(buckets.mate);

        if (candidateBuckets.length === 0) return null;
        const chosenBucket = candidateBuckets[Math.floor(Math.random() * candidateBuckets.length)];
        return chosenBucket[Math.floor(Math.random() * chosenBucket.length)];
    }

    _startTask(task) {
        if (!this.worker) return;
        this.activeTask = task;
        task.phase = 'configuring';
        task.stopSent = false;

        try { this.worker.ref(); } catch (e) { /* ignore */ }

        const desiredMultiPv = (task.level === 0) ? 200 : 1;
        const desiredChess960 = Boolean(task.chess960);
        const desiredVariant = task.uciVariant || 'chess';
        const desiredSkill = Math.max(0, Math.min(20, Math.floor(task.skill)));

        if (this.currentMultiPv !== desiredMultiPv) {
            this.sendCommand(`setoption name MultiPV value ${desiredMultiPv}`);
            this.currentMultiPv = desiredMultiPv;
        }
        if (this.currentChess960 !== desiredChess960) {
            this.sendCommand(`setoption name UCI_Chess960 value ${desiredChess960 ? 'true' : 'false'}`);
            this.currentChess960 = desiredChess960;
        }
        if (this.currentUciVariant !== desiredVariant) {
            this.sendCommand(`setoption name UCI_Variant value ${desiredVariant}`);
            this.sendCommand('ucinewgame');
            this.currentUciVariant = desiredVariant;
        }
        if (this.currentSkill !== desiredSkill) {
            this.sendCommand(`setoption name Skill Level value ${desiredSkill}`);
            this.currentSkill = desiredSkill;
        }

        // Guard in case readyok barrier never arrives
        task.safetyTimer = setTimeout(() => {
            if (this.activeTask === task && task.phase === 'configuring') {
                console.error('[SHARED_SF] Config readyok timeout — restarting worker');
                this._restartWorker('config_timeout');
            }
        }, 8000);

        this.sendCommand('isready');
    }

    _beginSearch(task) {
        const now = Date.now();
        task.phase = 'searching';
        task.startedAt = now;
        task.lastEvaluation = 0;
        task.lastWdl = null;
        task.multiPvEvals = [];
        task.moveTimeAccumulator = new Map();
        task.currentPvMove = null;
        task.lastPvMove = null;
        task.pvStableSince = now;
        task.pvLastUpdate = now;

        this.sendCommand(`position fen ${task.fen}`);
        if (task.level === 0 || task.level === 0.5) {
            this.sendCommand('go depth 1');
        } else {
            let mt = Math.max(50, Number(task.searchTimeMs) || 50);
            if (this.queue.length >= 4) {
                mt = Math.max(50, Math.min(mt, 350));
            } else if (this.queue.length >= 2) {
                mt = Math.max(50, Math.min(mt, 700));
            }
            this.sendCommand(`go movetime ${mt}`);
        }

        // Safety timer: send stop at 8s, hard-restart 1.5s later if still hung
        task.safetyTimer = setTimeout(() => {
            if (this.activeTask !== task || task.phase !== 'searching') return;
            console.error('[SHARED_SF] Search timeout (8s) — sending stop');
            task.stopSent = true;
            this.sendCommand('stop');
            task.hardKillTimer = setTimeout(() => {
                if (this.activeTask === task) {
                    console.error('[SHARED_SF] Search did not stop within 1.5s — restarting worker');
                    this._restartWorker('search_timeout');
                }
            }, 1500);
        }, 8000);
    }

    _pumpQueue() {
        if (this.isShuttingDown || this.activeTask || !this.isReady || !this.worker) return;

        while (this.queue.length > 0) {
            const next = this.queue.shift();
            if (next.cancelled) continue;
            this._startTask(next);
            return;
        }

        // Idle: allow Node process / CLI tests to exit cleanly
        try { this.worker.unref(); } catch (e) { /* ignore */ }
    }

    enqueueSearch({
        clientId,
        fen,
        uciVariant = 'chess',
        chess960 = false,
        skill = 10,
        level = 10,
        consistencyTime = 200,
        searchTimeMs = 200,
        callback
    }) {
        if (this.isShuttingDown) {
            if (typeof callback === 'function') {
                callback({ move: null, evaluation: 0, wdl: null, error: 'shutting_down' });
            }
            return;
        }

        // Supersede any queued task for the same client
        this.queue = this.queue.filter(t => t.clientId !== clientId);

        // If this client already has the active task, cancel it cleanly
        if (this.activeTask && this.activeTask.clientId === clientId) {
            this._cancelActiveTask(this.activeTask);
        }

        const task = {
            clientId,
            fen,
            uciVariant,
            chess960,
            skill,
            level,
            consistencyTime: Math.max(50, Number(consistencyTime) || 50),
            searchTimeMs: Math.max(50, Math.min(2000, Number(searchTimeMs) || 50)),
            callback,
            phase: 'queued',
            cancelled: false,
            stopSent: false,
            safetyTimer: null,
            hardKillTimer: null,
            cancelFallbackTimer: null
        };

        this.queue.push(task);
        this.ensureStarted();
        if (this.worker) {
            try { this.worker.ref(); } catch (e) { /* ignore */ }
        }
        if (this.isReady && !this.activeTask) {
            this._pumpQueue();
        }
    }

    _cancelActiveTask(task) {
        if (!task) return;
        task.cancelled = true;
        if (!task.stopSent && task.phase === 'searching') {
            task.stopSent = true;
            this.sendCommand('stop');
        }
        if (!task.cancelFallbackTimer) {
            task.cancelFallbackTimer = setTimeout(() => {
                if (this.activeTask === task) {
                    console.error('[SHARED_SF] Cancelled task hung — restarting worker');
                    this._restartWorker('cancel_timeout');
                }
            }, 2000);
            if (task.cancelFallbackTimer.unref) task.cancelFallbackTimer.unref();
        }
    }

    cancelClient(clientId) {
        this.queue = this.queue.filter(t => t.clientId !== clientId);
        if (this.activeTask && this.activeTask.clientId === clientId) {
            this._cancelActiveTask(this.activeTask);
        }
        if (!this.activeTask && this.queue.length === 0 && this.worker) {
            try { this.worker.unref(); } catch (e) { /* ignore */ }
        }
    }

    shutdown() {
        this.isShuttingDown = true;
        this._clearHandshakeTimers();
        if (this.activeTask) {
            this._clearTaskTimers(this.activeTask);
            this.activeTask = null;
        }
        this.queue = [];
        if (this.worker) {
            try { this.worker.terminate(); } catch (e) { /* ignore */ }
            this.worker = null;
        }
        this.isReady = false;
        this.uciReceived = false;
    }
}

module.exports = new SharedStockfish();
