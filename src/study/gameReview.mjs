import { Chess } from 'chess.js';

const positionKey = game => {
  const fields = game.fen().split(' ');
  // An en-passant target distinguishes legal positions only when a legal
  // en-passant capture exists (including the king-safety/pin restriction).
  if (!game.moves({ verbose: true }).some(move => String(move.flags).includes('e'))) fields[3] = '-';
  return fields.slice(0, 4).join(' ');
};
const normalizeSan = san => String(san ?? '').replace(/[!?+#]+/g, '').replace(/0-0-0/g, 'O-O-O').replace(/0-0/g, 'O-O');

/**
 * Compare a played game to the repertoire by legal position, not only by
 * identical move order. Custom-FEN PGNs retain their declared starting board.
 */
export function analyzeGameAgainstRepertoire(pgn, lines) {
  const parsedGame = new Chess();
  parsedGame.loadPgn(String(pgn ?? ''));
  const headers = parsedGame.header();
  const startFen = headers.FEN;
  const game = startFen ? new Chess(startFen) : new Chess();
  const history = parsedGame.history({ verbose: true });
  if (!history.length) throw new Error('De partij bevat geen zetten.');

  const nodes = new Map();
  for (const line of lines ?? []) {
    try {
      const replay = new Chess();
      replay.loadPgn(String(line.moves ?? ''));
      const lineFen = replay.header().FEN;
      const moves = replay.history({ verbose: true });
      if (!moves.length) continue;
      const cursor = lineFen ? new Chess(lineFen) : new Chess();
      for (const move of moves) {
        const key = positionKey(cursor);
        const node = nodes.get(key) ?? { continuations: new Map() };
        const normalized = normalizeSan(move.san);
        const existing = node.continuations.get(normalized) ?? { san: move.san, names: new Set() };
        existing.names.add(line.name || 'Naamloze variant');
        node.continuations.set(normalized, existing);
        nodes.set(key, node);
        cursor.move(move);
      }
    } catch {
      // An invalid legacy line must not prevent review of valid lines.
    }
  }

  const played = game;
  let firstDeviation = null;
  let matchedPlies = 0;
  let bestMatchName = '';
  let transpositionCount = 0;
  let ply = 0;
  while (ply < history.length) {
    const node = nodes.get(positionKey(played));
    const san = history[ply].san;
    const expected = node ? [...node.continuations.values()] : [];
    const matching = expected.find(item => normalizeSan(item.san) === normalizeSan(san));
    if (matching) {
      matchedPlies++;
      bestMatchName = [...matching.names][0] ?? bestMatchName;
      played.move(history[ply]);
      ply++;
      continue;
    }

    const lookahead = new Chess(played.fen());
    let rejoinPly = -1;
    const lookaheadLimit = history.length;
    for (let candidatePly = ply; candidatePly < lookaheadLimit; candidatePly++) {
      lookahead.move(history[candidatePly]);
      if (nodes.has(positionKey(lookahead))) {
        rejoinPly = candidatePly + 1;
        break;
      }
    }
    if (rejoinPly > ply) {
      transpositionCount += rejoinPly - ply;
      while (ply < rejoinPly) {
        played.move(history[ply]);
        ply++;
      }
      continue;
    }

    firstDeviation = {
      ply, san, expectedMoves: expected.map(item => item.san),
      side: history[ply].color === 'w' ? 'Wit' : 'Zwart',
      kind: node ? 'deviation' : 'gap',
    };
    break;
  }

  const startFields = (startFen ?? '').split(' ');
  const startFullmove = Math.max(1, Number.parseInt(startFields[5], 10) || 1);
  const startPlyOffset = startFields[1] === 'b' ? 1 : 0;
  const moveLabel = movePly => {
    const move = history[movePly];
    const fullmove = startFullmove + Math.floor((startPlyOffset + movePly) / 2);
    return fullmove + (move?.color === 'b' ? '...' : '.');
  };
  const players = (headers.White ?? 'Wit') + ' – ' + (headers.Black ?? 'Zwart');
  const result = headers.Result ?? '*';
  const matchSummary = matchedPlies
    ? 'repertoirezet gematcht: ' + matchedPlies + ' halve zetten' + (bestMatchName ? ' — ' + bestMatchName : '')
    : 'geen directe repertoirezetten gematcht';
  let deviationSummary = 'geen afwijking gevonden binnen de gespeelde zetten';
  if (firstDeviation?.kind === 'deviation') {
    deviationSummary = 'eerste afwijking bij ' + moveLabel(firstDeviation.ply) + ' ' + firstDeviation.san +
      ' (' + firstDeviation.side + ')' +
      (firstDeviation.expectedMoves.length ? '; opgeslagen vervolg(en): ' + firstDeviation.expectedMoves.join(', ') : '');
  } else if (firstDeviation?.kind === 'gap') {
    deviationSummary = 'repertoiredekking ontbreekt vanaf ' + moveLabel(firstDeviation.ply) + ' ' + firstDeviation.san +
      '; er was geen opgeslagen vervolg vanuit deze stelling';
  }
  const transpositionSummary = transpositionCount
    ? '; transpositie herkend na ' + transpositionCount + ' halve zetten in een andere zettenvolgorde'
    : '';

  return {
    players, result, plyCount: history.length, bestMatchName,
    matchedPlies, transpositionCount, firstDeviation,
    summary: players + ' (' + result + '): ' + matchSummary + transpositionSummary + '; ' + deviationSummary + '.',
  };
}
