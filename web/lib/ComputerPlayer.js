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

    init() {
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
        // Use SimpleEngine only for level -1 and -0.5
        if (this.simpleEngine && (this.level === -1 || this.level === -0.5)) {
            if (this.level === -1) {
                const divisor = String(variant).includes('kungfu') ? 1000 : 250;
                const thinkDelay = Math.min(3000, Math.max(100, Math.floor(remainingTimeMs / divisor) * 2) + 1000);
                console.log(`[COMPUTER] Level -1 (random), thinking for ${thinkDelay}ms (base + 1s bonus)`);
                setTimeout(() => {
                    this.simpleEngine.getRandomMove(fen, callback, variant);
                }, thinkDelay);
            } else {
                const calcStart = Date.now();
                this.simpleEngine.getMinimaxMove(fen, (result) => {
                    const calcTime = Date.now() - calcStart;
                    const MAX_WAIT = 2500;
                    const waitTime = Math.min(calcTime * 50, MAX_WAIT);
                    console.log(`[COMPUTER] Level -0.5 (minimax), calc took ${calcTime}ms, waiting ${waitTime}ms (50x, capped at ${MAX_WAIT}ms)`);
                    setTimeout(() => {
                        callback(result);
                    }, waitTime);
                }, 2, variant);
            }
            return;
        }

        const uciVariant = this.getUciVariant(variant);
        const variantParts = String(variant || 'standard').split(',').map(v => v.trim());
        const wantChess960 = variantParts.includes('freestyle') || variantParts.includes('chess960') || !!this.chess960Mode;
        const skill = Math.max(0, Math.min(20, Math.floor(this.level)));
        const divisor = String(variant).includes('kungfu') ? 1000 : 250;
        const consistencyTime = Math.max(50, Math.floor(remainingTimeMs / divisor));
        const searchTimeMs = Math.max(50, Math.min(2000, consistencyTime));

        this.thinkingStartTime = Date.now();
        this.pendingCallback = callback;

        console.log(`[COMPUTER] Level ${this.level} (${uciVariant}${wantChess960 ? '/960' : ''}), remaining: ${remainingTimeMs}ms, search: ${searchTimeMs}ms`);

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
                this.pendingCallback = null;
                const move = res ? res.move : null;
                const evaluation = (res && typeof res.evaluation === 'number') ? res.evaluation : 0;
                const wdl = (res && res.wdl) ? res.wdl : null;

                this.lastEvaluation = evaluation;
                this.lastWdl = wdl;

                const thinkingTime = Date.now() - this.thinkingStartTime;
                console.log(`[COMPUTER] Bestmove: ${move}, eval: ${evaluation}, took: ${thinkingTime}ms`);

                // Parse Crazyhouse drops (e.g. N@e4 or P@e4)
                if (move && move.includes('@')) {
                    const [pieceChar, square] = move.split('@');
                    const charMap = { 'p': 'pawn', 'n': 'knight', 'b': 'bishop', 'r': 'rook', 'q': 'queen' };
                    const pieceType = charMap[pieceChar.toLowerCase()];
                    const x = square.charCodeAt(0) - 97;
                    const y = 8 - parseInt(square[1], 10);

                    callback({
                        move,
                        evaluation,
                        wdl,
                        isDrop: true,
                        pieceType,
                        x,
                        y
                    });
                } else {
                    callback({ move, evaluation, wdl });
                }
            }
        });
    }

    /**
     * Crazyhouse: Get best move including drops
     */
    getCrazyhouseMove(fen, reserve, callback, remainingTimeMs = 60000) {
        if (this.level <= 0) {
            if (!this.simpleEngine) {
                const SimpleEngine = require('./SimpleEngine');
                this.simpleEngine = new SimpleEngine();
            }
            setTimeout(() => {
                this.simpleEngine.getCrazyhouseMove(fen, reserve, callback, this.level);
            }, 500);
            return;
        }

        this.getBestMove(fen, callback, remainingTimeMs, 'crazyhouse');
    }

    quit() {
        sharedStockfish.cancelClient(this._clientId);
        this.pendingCallback = null;
        this.pendingRequest = null;
        this.clearPonderState();
    }

    terminateProcess() {
        this.quit();
    }

    resetForNewGame() {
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
