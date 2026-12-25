/**
 * ComputerPlayer - Multi-variant Stockfish integration backed by SharedStockfish.
 *
 * All level >= 0 ComputerPlayer instances share a single serialized
 * Stockfish 2019-08-15 Multi-Variant worker via SharedStockfish.js so the server
 * stays well within Render Free's 512 MB RAM ceiling.
 *
 * Level -1: Random moves (SimpleEngine)
 * Level -0.5: Minimax depth 2 (SimpleEngine)
 * Level 0-20: Shared Stockfish with skill level adjustment
 */

const sharedStockfish = require('./SharedStockfish');

let nextClientId = 1;

class ComputerPlayer {
    constructor(level = 10) {
        this.level = level;
        this._clientId = nextClientId++;
        this.worker = null; // Compatibility stub: engines share SharedStockfish
        this.currentWorkerVariant = 'standard';
        this.lastEvaluation = 0;
        this.lastWdl = null;
        this.pendingCallback = null;
        this.pendingRequest = null;
        this.artificialThinkTimeout = null;
        this._requestSeq = 0;
        this.moveHistory = [];
        this.thinkingStartTime = 0;
        this.simpleEngine = null;
        this.chess960Mode = false;
        this.isPondering = false;
        this.stoppingPonder = false;

        // Use SimpleEngine only for level -1 and -0.5
        if (level === -1 || level === -0.5) {
            const SimpleEngine = require('./SimpleEngine');
            this.simpleEngine = new SimpleEngine();
        }
    }

    get isReady() {
        if (this.level === -1 || this.level === -0.5) {
            return true;
        }
        return sharedStockfish.isReady;
    }

    static getRequiredWorker() {
        return 'standard';
    }

    static shutdownSharedEngine() {
        sharedStockfish.shutdown();
    }

    prepareForVariant() {
        if (this.level === -1 || this.level === -0.5) return;
        sharedStockfish.ensureStarted();
    }

    static getElo(level) {
        if (level === -1) return 200;
        if (level === -0.5) return 300;
        if (level === 0) return 400;
        if (level === 0.5) return 600;
        // Stockfish levels 1-20 -> ELO 800-3080
        return 800 + (Math.max(1, Math.min(20, level)) - 1) * 120;
    }

    getElo() {
        return ComputerPlayer.getElo(this.level);
    }

    getLastEvaluation() {
        return this.lastEvaluation || 0;
    }

    /**
     * Compute a realistic, clock-aware artificial thinking duration (ms)
     * so no CPU level ever replies instantaneously or lands inside a single
     * 1s UI poll tick on normal clocks.
     */
    computeTargetThinkTime(remainingTimeMs = 60000, variant = 'standard') {
        const safeRemaining = (typeof remainingTimeMs === 'number' && Number.isFinite(remainingTimeMs) && remainingTimeMs >= 0)
            ? remainingTimeMs
            : 60000;
        const isKungFu = String(variant || '').toLowerCase().includes('kungfu');
        if (isKungFu) {
            return Math.round(425 * (0.85 + Math.random() * 0.3));
        }

        const consistencyTime = Math.max(50, Math.floor(safeRemaining / 250));
        let minFloor;
        if (safeRemaining >= 20000) {
            minFloor = 1100;
        } else if (safeRemaining >= 1000) {
            minFloor = Math.max(250, Math.floor(safeRemaining * 0.055));
        } else {
            minFloor = Math.max(120, Math.floor(safeRemaining * 0.25));
        }

        const baseTarget = Math.min(2400, Math.max(minFloor, consistencyTime * 4));
        const jitter = 0.85 + Math.random() * 0.3;
        return Math.min(2800, Math.max(minFloor, Math.round(baseTarget * jitter)));
    }

    _clearArtificialThinkTimeout() {
        if (this.artificialThinkTimeout) {
            clearTimeout(this.artificialThinkTimeout);
            this.artificialThinkTimeout = null;
        }
    }

    _scheduleDelayedCallback(seq, delayMs, fn) {
        this._clearArtificialThinkTimeout();
        if (delayMs <= 0) {
            if (seq === this._requestSeq) fn();
            return;
        }
        this.artificialThinkTimeout = setTimeout(() => {
            this.artificialThinkTimeout = null;
            if (seq !== this._requestSeq) return;
            fn();
        }, delayMs);
    }

    init() {
        this._requestSeq++;
        this._clearArtificialThinkTimeout();
        if (this.level === -1 || this.level === -0.5) return;
        sharedStockfish.cancelClient(this._clientId);
        sharedStockfish.ensureStarted();
    }

    sendCommand() {
        // No-op: commands are serialized by SharedStockfish
    }

    setChess960Mode(enabled) {
        this.chess960Mode = !!enabled;
    }

    clearPonderState() {
        this.isPondering = false;
        this.stoppingPonder = false;
    }

    /**
     * Map game variant names to UCI_Variant values supported by multi-variant Stockfish
     */
    getUciVariant(variant) {
        const variantMap = {
            'standard': 'chess',
            'freestyle': 'chess', // Chess960 handled via UCI_Chess960 option
            'chess960': 'chess',
            'atomic': 'atomic',
            '3check': '3check',
            'threecheck': '3check',
            'horde': 'horde',
            'kingofthehill': 'kingofthehill',
            'koth': 'kingofthehill',
            'racingkings': 'racingkings',
            'kungfu': 'chess',
            'crazyhouse': 'crazyhouse'
        };
        return variantMap[variant] || 'chess';
    }

    getBestMove(fen, callback, remainingTimeMs = 60000, variant = 'standard') {
        const seq = ++this._requestSeq;
        this._clearArtificialThinkTimeout();

        const safeRemainingMs = (typeof remainingTimeMs === 'number' && Number.isFinite(remainingTimeMs) && remainingTimeMs >= 0)
            ? remainingTimeMs
            : 60000;
        const isKungFu = String(variant || '').toLowerCase().includes('kungfu');

        // Use SimpleEngine only for level -1 and -0.5
        if (this.simpleEngine && (this.level === -1 || this.level === -0.5)) {
            if (this.level === -1) {
                const divisor = isKungFu ? 1000 : 250;
                let thinkDelay = Math.min(3000, Math.max(100, Math.floor(safeRemainingMs / divisor) * 2) + 1000);
                if (!isKungFu && safeRemainingMs < 20000) {
                    thinkDelay = Math.min(thinkDelay, this.computeTargetThinkTime(safeRemainingMs, variant));
                }
                console.log(`[COMPUTER] Level -1 (random), thinking for ${thinkDelay}ms (base + 1s bonus)`);
                this._scheduleDelayedCallback(seq, thinkDelay, () => {
                    this.simpleEngine.getRandomMove(fen, callback, variant);
                });
            } else {
                const targetThinkTime = this.computeTargetThinkTime(safeRemainingMs, variant);
                const calcStart = Date.now();
                this.simpleEngine.getMinimaxMove(fen, (result) => {
                    if (seq !== this._requestSeq) return;
                    const calcTime = Date.now() - calcStart;
                    const MAX_WAIT = 2800;
                    const scaledWait = Math.min(calcTime * 50, 2500);
                    const hasMove = Boolean(result && result.move);
                    const waitTime = hasMove
                        ? Math.min(MAX_WAIT, Math.max(scaledWait, Math.max(0, targetThinkTime - calcTime)))
                        : 0;
                    console.log(`[COMPUTER] Level -0.5 (minimax), calc took ${calcTime}ms, waiting ${waitTime}ms (target: ${targetThinkTime}ms, cap: ${MAX_WAIT}ms)`);
                    this._scheduleDelayedCallback(seq, waitTime, () => {
                        callback(result);
                    });
                }, 2, variant);
            }
            return;
        }

        const uciVariant = this.getUciVariant(variant);
        const variantParts = String(variant || 'standard').split(',').map(v => v.trim());
        const wantChess960 = variantParts.includes('freestyle') || variantParts.includes('chess960') || !!this.chess960Mode;
        const skill = Math.max(0, Math.min(20, Math.floor(this.level)));
        const divisor = isKungFu ? 1000 : 250;
        const consistencyTime = Math.max(50, Math.floor(safeRemainingMs / divisor));
        const searchTimeMs = Math.max(50, Math.min(2000, consistencyTime));
        const targetThinkTime = this.computeTargetThinkTime(safeRemainingMs, variant);

        this.thinkingStartTime = Date.now();
        this.pendingCallback = callback;

        console.log(`[COMPUTER] Level ${this.level} (${uciVariant}${wantChess960 ? '/960' : ''}), remaining: ${safeRemainingMs}ms, search: ${searchTimeMs}ms, targetThink: ${targetThinkTime}ms`);

        sharedStockfish.enqueueSearch({
            clientId: this._clientId,
            fen,
            uciVariant,
            chess960: wantChess960,
            skill,
            level: this.level,
            consistencyTime,
            searchTimeMs,
            callback: (res) => {
                if (seq !== this._requestSeq) return;
                this.pendingCallback = null;
                const move = res ? res.move : null;
                const evaluation = (res && typeof res.evaluation === 'number') ? res.evaluation : 0;
                const wdl = (res && res.wdl) ? res.wdl : null;

                this.lastEvaluation = evaluation;
                this.lastWdl = wdl;

                const thinkingTime = Date.now() - this.thinkingStartTime;

                // Parse Crazyhouse drops (e.g. N@e4 or P@e4)
                let payload;
                if (move && move.includes('@')) {
                    const [pieceChar, square] = move.split('@');
                    const charMap = { 'p': 'pawn', 'n': 'knight', 'b': 'bishop', 'r': 'rook', 'q': 'queen' };
                    const pieceType = charMap[pieceChar.toLowerCase()];
                    const x = square.charCodeAt(0) - 97;
                    const y = 8 - parseInt(square[1], 10);

                    payload = {
                        move,
                        evaluation,
                        wdl,
                        isDrop: true,
                        pieceType,
                        x,
                        y
                    };
                } else {
                    payload = { move, evaluation, wdl };
                }

                const remainingWait = (move && move !== '(none)') ? Math.max(0, targetThinkTime - thinkingTime) : 0;
                if (remainingWait > 0) {
                    console.log(`[COMPUTER] Bestmove: ${move}, eval: ${evaluation}, search: ${thinkingTime}ms — waiting ${remainingWait}ms more (target: ${targetThinkTime}ms)`);
                } else {
                    console.log(`[COMPUTER] Bestmove: ${move}, eval: ${evaluation}, took: ${thinkingTime}ms`);
                }

                this._scheduleDelayedCallback(seq, remainingWait, () => {
                    callback(payload);
                });
            }
        });
    }

    /**
     * Crazyhouse: Get best move including drops
     */
    getCrazyhouseMove(fen, reserve, callback, remainingTimeMs = 60000) {
        if (this.level <= 0) {
            const seq = ++this._requestSeq;
            this._clearArtificialThinkTimeout();
            if (!this.simpleEngine) {
                const SimpleEngine = require('./SimpleEngine');
                this.simpleEngine = new SimpleEngine();
            }
            const targetThinkTime = this.computeTargetThinkTime(remainingTimeMs, 'crazyhouse');
            const calcStart = Date.now();
            this.simpleEngine.getCrazyhouseMove(fen, reserve, (result) => {
                if (seq !== this._requestSeq) return;
                const calcTime = Date.now() - calcStart;
                const waitTime = (result && result.move) ? Math.max(0, targetThinkTime - calcTime) : 0;
                if (waitTime > 0) {
                    console.log(`[COMPUTER] Crazyhouse level ${this.level}: calc took ${calcTime}ms, waiting ${waitTime}ms more (target: ${targetThinkTime}ms)`);
                }
                this._scheduleDelayedCallback(seq, waitTime, () => {
                    callback(result);
                });
            }, this.level);
            return;
        }

        this.getBestMove(fen, callback, remainingTimeMs, 'crazyhouse');
    }

    quit() {
        this._requestSeq++;
        this._clearArtificialThinkTimeout();
        sharedStockfish.cancelClient(this._clientId);
        this.pendingCallback = null;
        this.pendingRequest = null;
        this.clearPonderState();
    }

    terminateProcess() {
        this.quit();
    }

    resetForNewGame() {
        this._requestSeq++;
        this._clearArtificialThinkTimeout();
        sharedStockfish.cancelClient(this._clientId);
        this.clearPonderState();
        this.chess960Mode = false;
        this.pendingCallback = null;
        this.pendingRequest = null;
        this.moveHistory = [];
        this.thinkingStartTime = 0;
        this.lastEvaluation = 0;
        this.lastWdl = null;
        console.log('[COMPUTER] Engine reset for new game — shared worker remains alive');
    }
}

module.exports = ComputerPlayer;
