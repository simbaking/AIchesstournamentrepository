/**
 * EnginePool - Thin wrapper delegating evaluations to SharedStockfish so no
 * extra Stockfish or Fairy-Stockfish worker threads are ever spawned.
 */
const sharedStockfish = require('./SharedStockfish');

let nextPoolClientId = 100000;

class EnginePool {
    getUciVariant(variant) {
        const variantMap = {
            'standard': 'chess',
            'freestyle': 'chess',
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

    evaluate(fen, variant) {
        return new Promise((resolve, reject) => {
            const clientId = nextPoolClientId++;
            const uciVariant = this.getUciVariant(variant);
            const chess960 = variant === 'freestyle' || variant === 'chess960';

            sharedStockfish.enqueueSearch({
                clientId,
                fen,
                uciVariant,
                chess960,
                skill: 20,
                level: 20,
                consistencyTime: 100,
                searchTimeMs: 250,
                callback: (res) => {
                    if (res && res.error) {
                        reject(new Error(res.error));
                    } else {
                        resolve(res ? (res.evaluation || 0) : 0);
                    }
                }
            });
        });
    }
}

module.exports = new EnginePool();
