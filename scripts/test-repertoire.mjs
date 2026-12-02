import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Chess, validateFen } from 'chess.js';
import { canonicalPositionKey } from '../src/study/positionIdentity.mjs';
import { scheduleMoveResult, scheduleLineResult, scheduleLineGrade, scheduleFsrsMoveResult, scheduleFsrsLineGrade, isDue, selectDueOwnPly } from '../src/study/scheduling.mjs';
import { loadTrainingLine, isOwnTrainingPly } from '../src/study/trainingBoard.mjs';
import { splitPgnCollection } from '../src/study/pgn.mjs';
import { analyzeGameAgainstRepertoire } from '../src/study/gameReview.mjs';
import { validateBackup } from '../src/study/backup.mjs';
import { collectKnownContinuationSans, rankCoverageMoves, summarizeCoverageMoves } from '../src/study/coverage.mjs';
import { calculateRepertoireMetrics, calculateRepertoireQuality } from '../src/study/analytics.mjs';
import { buildRepertoireTree, getRepertoireContinuations } from '../src/study/repertoireTree.mjs';
import { buildRepertoireMoveTree } from '../src/study/repertoireMoveTree.mjs';
import { analyzeTranspositions } from '../src/study/transpositions.mjs';
import { rankTrainingLines } from '../src/study/trainingPriority.mjs';
import { identifyOpening, listOpeningCatalog } from '../src/study/openingCatalog.mjs';
import { evaluationLossCp } from '../src/study/engineAudit.mjs';

let checks = 0;
function check(condition, message) { assert.ok(condition, message); checks++; }
function equal(actual, expected, message) { assert.equal(actual, expected, message); checks++; }
function throws(fn, message) { assert.throws(fn, undefined, message); checks++; }
function gameFromPgn(pgn) { const game = new Chess(); game.loadPgn(pgn); return game; }
function play(game, san, label = san) { const result = game.move(san); check(result, 'Zet moet legaal zijn: ' + label); return result; }
function positionKey(game) { return game.fen().split(' ').slice(0, 4).join(' '); }
function normalizeSan(san) { return san.replace(/[!?+#]+/g, '').replace(/0-0-0/g, 'O-O-O').replace(/0-0/g, 'O-O'); }

// 0b. Adaptive training priority inspired by Tabia's MIT-licensed due-line picker.
const priorityNow = 1_800_000_000_000;
const priorityLines = [
  { id: 'future', due: priorityNow + 2 * 86_400_000, intervalDays: 1 },
  { id: 'old-strong', due: priorityNow - 5 * 86_400_000, intervalDays: 12 },
  { id: 'weak-due', due: priorityNow - 86_400_000, intervalDays: 0 },
  { id: 'same-interval-old', due: priorityNow - 4 * 86_400_000, intervalDays: 3 },
  { id: 'same-interval-new', due: priorityNow - 86_400_000, intervalDays: 3 },
];
const priorityOrder = rankTrainingLines(priorityLines, {
  'same-interval-old:0': { seen: 4, misses: 3, due: priorityNow - 4 * 86_400_000 },
}, {}, priorityNow).map(line => line.id);
equal(priorityOrder[0], 'weak-due', 'zwakste vervallen variant komt eerst');
equal(priorityOrder[1], 'same-interval-old', 'bij gelijk interval komt de meest vervallen variant eerst');
equal(priorityOrder[priorityOrder.length - 1], 'future', 'toekomstige variant komt na vervallen varianten');
equal(rankTrainingLines(priorityLines, {}, {}, priorityNow).length, priorityLines.length, 'prioritering verliest geen varianten');

// 0c. Offline ECO/opening recognition: exact matches, prefix matches, and unknown inputs.
const scotchOpening = identifyOpening('1. e4 e5 2. Nf3 Nc6 3. d4 exd4 4. Nxd4');
equal(scotchOpening?.eco, 'C45', 'Schots wordt offline herkend met ECO-code');
equal(scotchOpening?.name, 'Schots – hoofdvariant', 'Schotse hoofdvariant krijgt de juiste naam');
check(scotchOpening?.exact, 'exacte openingslijn wordt als exact gemarkeerd');
const scotchPrefix = identifyOpening('1. e4 e5 2. Nf3 Nc6 3. d4 exd4 4. Nxd4 Nf6 5. Nc3 Bb4 6. Nxc6 bxc6 7. e5 Qe7 8. Qe2 Nd5 9. Bd2');
check(typeof scotchPrefix?.eco === 'string', 'verlengde lijn krijgt een ECO-herkenning uit de offline catalogus');
check(scotchPrefix?.exact === false, 'verlengde lijn krijgt voorlopige herkenning wanneer de volledige zettenreeks niet in de catalogus staat');
equal(identifyOpening('ongeldige PGN'), null, 'ongeldige PGN geeft geen opening');
check(listOpeningCatalog().length >= 35, 'offline catalogus bevat een bruikbare basisset');
check(listOpeningCatalog().length >= 3800, 'offline catalogus bevat de volledige Lichess ECO-basisset');
const najdorfOpening = identifyOpening('1. e4 c5 2. Nf3 d6 3. d4 cxd4 4. Nxd4 Nf6 5. Nc3 a6');
equal(najdorfOpening?.eco, 'B90', 'Najdorf wordt offline herkend met de verwachte ECO-code');
check(najdorfOpening?.name.toLowerCase().includes('najdorf'), 'Najdorf-herkenning bevat de openingsnaam');
const catalanOpening = identifyOpening('1. d4 Nf6 2. c4 e6 3. g3');
check(catalanOpening?.name.toLowerCase().includes('catalan') || catalanOpening?.name.toLowerCase().includes('catalaans'), 'Catalaans wordt offline herkend');


// 0d. Engine evaluation loss must be measured from the moving player's perspective.
equal(evaluationLossCp(30, -70, 'w'), 100, 'wit verliest 1 pion bij evaluatiedaling van +0.30 naar -0.70');
equal(evaluationLossCp(-30, 70, 'b'), 100, 'zwart verliest 1 pion wanneer wit-evaluatie van -0.30 naar +0.70 gaat');
equal(evaluationLossCp(50, 10, 'b'), 0, 'zwart krijgt geen negatieve verlieswaarde als de gespeelde zet beter scoort');
equal(evaluationLossCp(Number.NaN, 10, 'w'), null, 'ongeldige engine-evaluatie levert geen verlieswaarde op');

// 0e. Rating/database coverage must be weighted by observed move frequency.
const coverageSummary = summarizeCoverageMoves([
  { san: 'e5', uci: 'e7e5', white: 60, draws: 20, black: 20 },
  { san: 'c5', uci: 'c7c5', white: 30, draws: 20, black: 50 },
  { san: 'e6', uci: 'e7e6', white: 5, draws: 5, black: 5 },
], ['e5'], 20);
equal(coverageSummary.totalGames, 200, 'dekking telt alleen zetten met voldoende partijen');
equal(coverageSummary.coveredGames, 100, 'dekking telt alle partijen achter bekende zetten');
equal(coverageSummary.weightedCoverage, 50, 'dekking wordt gewogen naar partijfrequentie');
equal(coverageSummary.missingMoves.length, 1, 'ontbrekende vervolgen worden op bruikbare steekproef gefilterd');
equal(coverageSummary.missingMoves[0].san, 'c5', 'meest relevante ontbrekende zet blijft beschikbaar');
equal(summarizeCoverageMoves([], []).weightedCoverage, null, 'geen databasegegevens geven geen misleidend percentage');

const coverageCustomStartFen = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
const coverageCustomFenPgn = '[Event "Custom FEN coverage"]\n[SetUp "1"]\n[FEN "' + coverageCustomStartFen + '"]\n\n1... c5 2. Nf3 d6 *';
const coverageCustomPosition = new Chess(coverageCustomStartFen);
play(coverageCustomPosition, 'c5', 'custom-FEN coverage position');
const customFenKnownReplies = collectKnownContinuationSans(
  [{ id: 'custom-fen', moves: coverageCustomFenPgn }],
  coverageCustomPosition.fen(),
);
check(customFenKnownReplies.includes('Nf3'), 'coverage herkent een bestaande vervolgzet vanuit de FEN-header van een variant');
equal(
  collectKnownContinuationSans([{ id: 'custom-fen', moves: coverageCustomFenPgn }], new Chess().fen()).length,
  0,
  'een custom-FEN-variant wordt niet ten onrechte vanaf de standaard beginstelling afgespeeld',
);
const noCastlingCoverageFen = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b - - 0 1';
const noCastlingCoveragePosition = new Chess(noCastlingCoverageFen);
play(noCastlingCoveragePosition, 'c5', 'custom-FEN coverage zonder rokaderechten');
equal(
  collectKnownContinuationSans([{ id: 'custom-fen', moves: coverageCustomFenPgn }], noCastlingCoveragePosition.fen()).length,
  0,
  'coverage verwart custom-FEN-posities met verschillende rokaderechten niet',
);
const standardCoveragePgn = '1. e4 c5 2. Nf3 d6';
const standardCoveragePosition = new Chess();
play(standardCoveragePosition, 'e4', 'standard coverage e4');
play(standardCoveragePosition, 'c5', 'standard coverage c5');
const transposedKnownReplies = collectKnownContinuationSans([
  { id: 'standard-route', moves: standardCoveragePgn },
  { id: 'custom-route', moves: coverageCustomFenPgn },
], standardCoveragePosition.fen());
check(transposedKnownReplies.includes('Nf3'), 'coverage behoudt vervolgzetten uit standaard PGN-routes');

const uncapturableEpCoverageLine = {
  id: 'coverage-uncapturable-ep',
  moves: '1. e4 d5 2. exd5',
};
const uncapturableEpCoverageFen = 'rnbqkbnr/ppp1pppp/8/3p4/4P3/8/PPPP1PPP/RNBQKBNR w KQkq d6 0 2';
check(
  collectKnownContinuationSans([uncapturableEpCoverageLine], uncapturableEpCoverageFen).includes('exd5'),
  'coverage herkent vervolgen wanneer een aangeleverd FEN een onbruikbaar en-passantdoelveld bevat',
);

const legalEpCoveragePosition = gameFromPgn('1. e4 a6 2. e5 d5');
const legalEpCoverageFen = legalEpCoveragePosition.fen({ forceEnpassantSquare: true });
const legalEpCoverageLine = {
  id: 'coverage-legal-ep',
  moves: '1. e4 a6 2. e5 d5 3. exd6',
};
check(
  collectKnownContinuationSans([legalEpCoverageLine], legalEpCoverageFen).includes('exd6'),
  'coverage behoudt een werkelijk legale en-passantslag als vervolg',
);
const legalEpWithoutRight = legalEpCoverageFen.split(/\s+/);
legalEpWithoutRight[3] = '-';
equal(
  collectKnownContinuationSans([legalEpCoverageLine], legalEpWithoutRight.join(' ')).length,
  0,
  'coverage verwart een positie zonder legaal en-passantrecht niet met een positie waar exd6 legaal is',
);
equal(
  collectKnownContinuationSans([uncapturableEpCoverageLine], 'ongeldige FEN').length,
  0,
  'ongeldige doelstelling geeft geen fout of valse repertoiredekking',
);


// 1. Canonical repertoire examples: PGN parsing, turn, legal replay and FEN consistency.
const examples = [
  { name: 'Schots gambiet', pgn: '1. e4 e5 2. Nf3 Nc6 3. d4 exd4 4. Bc4', plies: 7, turn: 'b' },
  { name: 'Schotse hoofdvariant', pgn: '1. e4 e5 2. Nf3 Nc6 3. d4 exd4 4. Nxd4', plies: 7, turn: 'b' },
  { name: 'Najdorf', pgn: '1. e4 c5 2. Nf3 d6 3. d4 cxd4 4. Nxd4 Nf6 5. Nc3 a6', plies: 10, turn: 'w' },
  { name: 'Konings-Indisch basis', pgn: '1. d4 Nf6 2. c4 g6 3. Nc3 Bg7 4. e4 d6', plies: 8, turn: 'w' },
  { name: 'Italiaans', pgn: '1. e4 e5 2. Nf3 Nc6 3. Bc4 Bc5', plies: 6, turn: 'w' },
  { name: 'Caro-Kann Panov', pgn: '1. e4 c6 2. d4 d5 3. exd5 cxd5 4. c4 Nf6', plies: 8, turn: 'w' },
];
for (const example of examples) {
  const game = gameFromPgn(example.pgn);
  equal(game.history().length, example.plies, example.name + ': aantal halve zetten');
  equal(game.turn(), example.turn, example.name + ': aan zet');
  const replay = new Chess();
  for (const san of game.history()) play(replay, san, example.name + ' ' + san);
  equal(replay.fen(), game.fen(), example.name + ': replay moet dezelfde stelling opleveren');
  const restored = new Chess(game.fen());
  equal(restored.fen(), game.fen(), example.name + ': FEN moet herstelbaar zijn');
  check(restored.moves().length > 0, example.name + ': stelling moet legale zetten hebben');
}

// 2. Repertoire tree branches: sibling branches share a prefix, diverge correctly, and can be replayed.
const parent = gameFromPgn('1. e4 e5 2. Nf3 Nc6');
const branchA = gameFromPgn('1. e4 e5 2. Nf3 Nc6 3. Bb5');
const branchB = gameFromPgn('1. e4 e5 2. Nf3 Nc6 3. Bc4');
equal(parent.history().join(' '), branchA.history().slice(0, 4).join(' '), 'tak A moet de ouderlijn delen');
equal(parent.history().join(' '), branchB.history().slice(0, 4).join(' '), 'tak B moet de ouderlijn delen');
check(branchA.fen() !== branchB.fen(), 'alternatieve takken moeten verschillende stellingen opleveren');
equal(branchA.history().slice(0, 4).join(' '), branchB.history().slice(0, 4).join(' '), 'varianten moeten tot de vertakking identiek blijven');
const replayBranch = gameFromPgn(branchA.pgn());
equal(replayBranch.fen(), branchA.fen(), 'opgeslagen variant moet dezelfde stelling herstellen');

// 3. Alternatives: multiple legal moves must remain available; a repertoire answer is not the only legal move.
const opening = gameFromPgn('1. e4 e5 2. Nf3 Nc6');
const legalAlternatives = opening.moves();
for (const san of ['Bb5', 'Bc4', 'd4', 'Nc3']) check(legalAlternatives.includes(san), 'legaal alternatief beschikbaar: ' + san);
check(!legalAlternatives.includes('Qh9'), 'ongeldige zet mag niet als legaal worden getoond');
equal(normalizeSan('O-O+!?'), 'O-O', 'SAN-normalisatie voor korte rokade');
equal(normalizeSan('0-0-0#'), 'O-O-O', 'SAN-normalisatie voor lange rokade');
equal(normalizeSan('Qh5+!'), 'Qh5', 'SAN-normalisatie voor schaak en annotaties');

// 4. Special moves: castling, en passant, promotion, checkmate, stalemate.
const castle = new Chess();
for (const san of ['e4','e5','Nf3','Nc6','Bc4','Nf6']) play(castle, san);
check(castle.moves().includes('O-O'), 'korte rokade moet legaal zijn wanneer het pad vrij is');
play(castle, 'O-O');
check(castle.fen().includes('KQkq') === false, 'rokade-rechten moeten na rokade zijn bijgewerkt');

const ep = gameFromPgn('1. e4 a6 2. e5 d5');
check(ep.moves({ square: 'e5' }).includes('exd6'), 'en-passant-slag moet legaal zijn');
play(ep, 'exd6');
equal(ep.get('d5'), undefined, 'en-passant moet de geslagen pion verwijderen');

const promotion = new Chess('8/P7/8/8/8/7k/8/7K w - - 0 1');
check(promotion.moves({ square: 'a7' }).some(m => m.startsWith('a8=')), 'promotiezetten moeten worden gegenereerd');
play(promotion, 'a8=Q');
equal(promotion.get('a8')?.type, 'q', 'promotie moet dame opleveren');

const mate = gameFromPgn('1. f3 e5 2. g4 Qh4#');
check(mate.isCheckmate(), 'matstelling herkennen');
equal(mate.moves().length, 0, 'geen legale zetten na mat');
const stale = new Chess('7k/5Q2/6K1/8/8/8/8/8 b - - 0 1');
check(stale.isStalemate(), 'patstelling herkennen');
check(validateFen(stale.fen()).ok, 'geldige FEN moet worden geaccepteerd');
check(!validateFen('not-a-fen').ok, 'ongeldige FEN moet worden afgewezen');

// 5. Transpositions: move order differs but the resulting position signature is identical.
const transpositionA = new Chess();
for (const san of ['Nf3','d5','g3','Nf6','Bg2','e6']) play(transpositionA, san);
const transpositionB = new Chess();
for (const san of ['g3','d5','Bg2','Nf6','Nf3','e6']) play(transpositionB, san);
equal(positionKey(transpositionA), positionKey(transpositionB), 'transponerende zetten moeten dezelfde positie-signatuur geven');

// 5b. Position-based repertoire graph merges shared branches and transpositions.
const tree = buildRepertoireTree([
  { id: 'scotch-bb5', name: 'Schots met Bb5', moves: '1. e4 e5 2. Nf3 Nc6 3. Bb5' },
  { id: 'scotch-bc4', name: 'Schots met Bc4', moves: '1. e4 e5 2. Nf3 Nc6 3. Bc4' },
  { id: 'fianchetto-a', name: 'Fianchetto volgorde A', moves: '1. Nf3 d5 2. g3 Nf6 3. Bg2 g6' },
  { id: 'fianchetto-b', name: 'Fianchetto volgorde B', moves: '1. g3 d5 2. Nf3 Nf6 3. Bg2 g6' },
]);
equal(tree.validLines, 4, 'repertoireboom verwerkt alle geldige varianten');
equal(tree.invalidLines, 0, 'repertoireboom rapporteert geen ongeldige varianten');
const startMoves = getRepertoireContinuations(tree, new Chess().fen());
check(startMoves.some(move => move.san === 'e4') && startMoves.some(move => move.san === 'Nf3') && startMoves.some(move => move.san === 'g3'), 'boom toont verschillende beginzetten als aparte takken');
const afterE4 = new Chess();
afterE4.move('e4');
const afterE5 = new Chess(afterE4.fen());
afterE5.move('e5');
afterE5.move('Nf3');
afterE5.move('Nc6');
const scotchBranches = getRepertoireContinuations(tree, afterE5.fen());
check(scotchBranches.some(move => move.san === 'Bb5') && scotchBranches.some(move => move.san === 'Bc4'), 'gedeelde stelling behoudt beide Schotse takken');
const fianchettoPositionA = new Chess();
for (const san of ['Nf3','d5','g3','Nf6','Bg2','g6']) fianchettoPositionA.move(san);
const fianchettoNode = tree.nodes.find(node => node.key === positionKey(fianchettoPositionA));
check(fianchettoNode, 'transpositiepositie staat als één gedeelde node in de boom');
check(fianchettoNode.pathCount >= 2, 'transpositiepositie bewaart beide verschillende zettenvolgordes');
check(tree.transpositionPositions >= 1, 'boom telt transpositieposities');
equal(getRepertoireContinuations(tree, 'invalid fen').length, 0, 'onbekende stelling geeft geen repertoirezetten');

// 5c. A shared graph node keeps its shortest relative ply regardless of input order.
const longTranspositionLine = {
  id: 'long-route',
  name: 'Omweg naar Nf3',
  moves: '1. Na3 Nf6 2. Nb1 Ng8 3. Nf3',
};
const shortTranspositionLine = {
  id: 'short-route',
  name: 'Direct Nf3',
  moves: '1. Nf3',
};
const repeatedPositionKey = positionKey(gameFromPgn('1. Nf3'));
const longFirstGraph = buildRepertoireTree([longTranspositionLine, shortTranspositionLine]);
const shortFirstGraph = buildRepertoireTree([shortTranspositionLine, longTranspositionLine]);
const longFirstPosition = longFirstGraph.nodes.find(node => node.key === repeatedPositionKey);
const shortFirstPosition = shortFirstGraph.nodes.find(node => node.key === repeatedPositionKey);
equal(longFirstPosition?.ply, 1, 'transpositienode gebruikt de kortste zettenafstand, ook als de langere route eerst komt');
equal(shortFirstPosition?.ply, 1, 'transpositienode blijft dezelfde zettenafstand bij omgekeerde invoervolgorde');
equal(longFirstPosition?.pathCount, 2, 'transpositie behoudt beide verschillende zettenreeksen');

// 5d. The displayed move tree keeps custom-FEN roots separate and uses PGN fullmove numbers.
const customMoveTreeFen = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 12';
const customMoveTreePgnA = '[Event "Custom start A"]\n[SetUp "1"]\n[FEN "' + customMoveTreeFen + '"]\n\n12... c5 13. Nf3 *';
const customMoveTreePgnB = '[Event "Custom start B"]\n[SetUp "1"]\n[FEN "' + customMoveTreeFen + '"]\n\n12... e5 13. Nf3 *';
const moveDisplayTree = buildRepertoireMoveTree([
  { id: 'standard-display', name: 'Standaard', moves: '1. e4 e5 2. Nf3' },
  { id: 'custom-display-a', name: 'Custom met c5', moves: customMoveTreePgnA },
  { id: 'custom-display-b', name: 'Custom met e5', moves: customMoveTreePgnB },
]);
equal(moveDisplayTree.validLines, 3, 'move tree accepteert standaard- en custom-FEN-varianten');
equal(moveDisplayTree.invalidLines, 0, 'geldige custom-FEN-varianten worden niet afgewezen');
equal(moveDisplayTree.roots.length, 2, 'standaard en custom FEN krijgen afzonderlijke boomwortels');
const standardDisplayRoot = moveDisplayTree.roots.find(root => root.isStandard);
const customDisplayRoot = moveDisplayTree.roots.find(root => !root.isStandard);
check(standardDisplayRoot && customDisplayRoot, 'beide startposities blijven afzonderlijk beschikbaar');
equal(customDisplayRoot?.turn, 'b', 'custom-FEN-wortel bewaart zwart aan zet');
equal(customDisplayRoot?.moveNumber, 12, 'custom-FEN-wortel bewaart het oorspronkelijke zetnummer');
equal(customDisplayRoot?.positionKey, canonicalPositionKey(customMoveTreeFen), 'custom-FEN-wortel bewaart canonieke positie-identiteit');
equal(customDisplayRoot?.lineIds.length, 2, 'varianten met dezelfde custom-FEN-start delen hun wortel');
check(customDisplayRoot?.moves.some(move => move.san === 'c5'), 'custom-FEN-wortel bevat de eerste zwarte c5-zet');
check(customDisplayRoot?.moves.some(move => move.san === 'e5'), 'custom-FEN-wortel behoudt alternatieve eerste zetten');
const customC5Node = customDisplayRoot?.moves.find(move => move.san === 'c5');
equal(customC5Node?.color, 'b', 'eerste custom-FEN-zet wordt als zwarte zet getoond');
equal(customC5Node?.moveNumber, 12, 'eerste zwarte custom-FEN-zet wordt als 12... genummerd');
const customNf3Node = customC5Node?.children.find(move => move.san === 'Nf3');
equal(customNf3Node?.color, 'w', 'antwoord na custom-FEN-start wordt als witte zet getoond');
equal(customNf3Node?.moveNumber, 13, 'witte antwoordzet behoudt zetnummer 13');
check(standardDisplayRoot?.moves.some(move => move.san === 'e4'), 'standaardbegin blijft een eigen zettenboomwortel');

 // 5e. The move-order tree must use the same canonical position keys as the shared graph.
 const uncapturableEpMoveTreeLine = {
   id: 'ep-move-tree-uncapturable',
   name: 'Onbruikbare en-passantmarker in zetboom',
   moves: '1. e4 d5 *',
 };
 const uncapturableEpMoveGraph = buildRepertoireTree([uncapturableEpMoveTreeLine]);
 const uncapturableEpMoveDisplay = buildRepertoireMoveTree([uncapturableEpMoveTreeLine]);
 const uncapturableEpRoot = uncapturableEpMoveDisplay.roots.find(root => root.isStandard);
 const uncapturableEpD5Node = uncapturableEpRoot?.moves.find(move => move.san === 'e4')?.children.find(move => move.san === 'd5');
 const uncapturableEpD5Position = gameFromPgn('1. e4 d5 *');
 check(uncapturableEpD5Node, 'zetboom bevat de stelling na 1. e4 d5');
 equal(
   uncapturableEpD5Node?.positionKey,
   canonicalPositionKey(uncapturableEpD5Position),
   'zetboom gebruikt dezelfde canonieke identiteit als de gedeelde stellingengraaf',
 );
 check(
   uncapturableEpMoveGraph.nodes.some(node => node.key === uncapturableEpD5Node?.positionKey),
   'zetboompositie na ...d5 kan via de canonieke sleutel in de gedeelde graaf worden teruggevonden',
 );

 const legalEpMoveTreeFen = '4k3/3p4/8/4P3/8/8/8/4K3 b - - 0 1';
 const legalEpMoveTreePgn = '[SetUp "1"]\n[FEN "' + legalEpMoveTreeFen + '"]\n\n1... d5 *';
 const legalEpMoveDisplay = buildRepertoireMoveTree([
   { id: 'ep-move-tree-legal', name: 'Legale en-passantslag in zetboom', moves: legalEpMoveTreePgn },
 ]);
 const legalEpMoveRoot = legalEpMoveDisplay.roots.find(root => !root.isStandard);
 const legalEpD5Node = legalEpMoveRoot?.moves.find(move => move.san === 'd5');
 const legalEpD5Position = new Chess(legalEpMoveTreeFen);
 legalEpD5Position.move('d5');
 equal(
   legalEpD5Node?.positionKey,
   canonicalPositionKey(legalEpD5Position),
   'zetboom behoudt een en-passantrecht wanneer de capture legaal is',
 );
 check(
   legalEpD5Node?.positionKey.endsWith(' d6'),
   'legale en-passantdoelvelden blijven onderdeel van de positie-identiteit in de zetboom',
 );



 // 5f. The workspace highlights every move-order occurrence of the current legal position.
 const transpositionDisplayLineA = {
   id: 'display-route-a',
   name: 'Paard eerst',
   moves: '1. Nf3 d5 2. g3 Nf6 3. Bg2',
 };
 const transpositionDisplayLineB = {
   id: 'display-route-b',
   name: 'Fianchetto eerst',
   moves: '1. g3 d5 2. Nf3 Nf6 3. Bg2',
 };
 const transpositionDisplayTree = buildRepertoireMoveTree([
   transpositionDisplayLineA,
   transpositionDisplayLineB,
 ]);
 function findMoveTreeNode(root, sans) {
   let siblings = root?.moves ?? [];
   let node = null;
   for (const san of sans) {
     node = siblings.find(candidate => candidate.san === san) ?? null;
     if (!node) return null;
     siblings = node.children;
   }
   return node;
 }
 const routeAEnd = findMoveTreeNode(transpositionDisplayTree.roots[0], ['Nf3', 'd5', 'g3', 'Nf6', 'Bg2']);
 const routeBEnd = findMoveTreeNode(transpositionDisplayTree.roots[0], ['g3', 'd5', 'Nf3', 'Nf6', 'Bg2']);
 check(routeAEnd && routeBEnd, 'beide zettenvolgordes blijven afzonderlijk in de zichtbare zettenboom');
 equal(routeAEnd?.positionKey, routeBEnd?.positionKey, 'verschillende zettenvolgordes delen dezelfde canonieke eindstelling');
 const currentViaRouteB = gameFromPgn(transpositionDisplayLineB.moves);
 equal(
   canonicalPositionKey(currentViaRouteB),
   routeAEnd?.positionKey,
   'de huidige stelling via route B identificeert ook de node uit route A',
 );
 const uncapturableEpDisplayFen = 'rnbqkbnr/ppp1pppp/8/3p4/4P3/8/PPPP1PPP/RNBQKBNR w KQkq d6 0 2';
 const uncapturableEpDisplayFenWithoutTarget = uncapturableEpDisplayFen.replace(' d6 ', ' - ');
 equal(
   canonicalPositionKey(uncapturableEpDisplayFen),
   canonicalPositionKey(uncapturableEpDisplayFenWithoutTarget),
   'de huidige-stellingmarkering negeert een onbruikbaar en-passantdoelveld',
 );
 const appMoveTreeSource = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
 check(
   appMoveTreeSource.includes('const currentPositionKey = canonicalPositionKey(game);'),
   'workspace berekent één canonieke identiteit voor de huidige bordstelling',
 );
 check(
   appMoveTreeSource.includes('const isCurrent = currentPositionKey === node.positionKey;'),
   'workspace markeert gedeelde stellingen onafhankelijk van de gevolgde zettenvolgorde',
 );
 check(
   !appMoveTreeSource.includes('currentHistory.length === node.ply'),
   'workspace gebruikt geen SAN-prefixlengte meer om een transpositie te herkennen',
 );

// 6. PGN collection import semantics: multiple tagged games, metadata, and invalid-game handling.
const collection = `[Event "Schots - hoofdvariant"]
[Site "?"]
[Result "*"]

1. e4 e5 2. Nf3 Nc6 *

[Event "Schots - alternatief"]
[Site "?"]
[Result "*"]

1. e4 e5 2. Nf3 Nf6 *
`;
const chunks = collection.trim().split(/(?=\[Event\s+")/).map(chunk => chunk.trim()).filter(Boolean);
equal(chunks.length, 2, 'PGN-verzameling moet in twee partijen worden gesplitst');
const importedNames = chunks.map(chunk => chunk.match(/\[Event\s+"([^"]+)"\]/)?.[1]);
equal(importedNames[0], 'Schots - hoofdvariant', 'eerste PGN-naam uit metadata');
equal(importedNames[1], 'Schots - alternatief', 'tweede PGN-naam uit metadata');
for (const chunk of chunks) check(gameFromPgn(chunk).history().length > 0, 'elke geïmporteerde PGN bevat zetten');
throws(() => gameFromPgn('1. e4 e5 2. Qh9'), 'ongeldige PGN moet worden afgewezen');
throws(() => gameFromPgn('1. e4 e5 2. Nf3 Nf6 3. Qh5?? Qh4'), 'illegale zetvolgorde moet worden afgewezen');

// 7. Spaced-repetition scheduling invariants mirrored from the app's interval policy.
function nextInterval(remembered, previousInterval, nextSeen, recentMisses) {
  return remembered
    ? Math.min(120, Math.max(1, recentMisses ? 1 : previousInterval ? Math.round(previousInterval * (nextSeen <= 2 ? 2 : 1.8)) : nextSeen <= 1 ? 1 : 3))
    : 0;
}
equal(nextInterval(true, 0, 1, 0), 1, 'eerste goede herhaling: één dag');
equal(nextInterval(true, 1, 2, 0), 2, 'tweede goede herhaling: twee dagen');
equal(nextInterval(true, 2, 3, 0), 4, 'interval groeit bij goede herinnering');
equal(nextInterval(true, 30, 4, 1), 1, 'recente missers verkorten interval');
equal(nextInterval(false, 7, 5, 0), 0, 'fout antwoord zet interval terug');
equal(nextInterval(true, 100, 8, 0), 120, 'interval wordt begrensd op 120 dagen');
const now = Date.now();
const moveMemory = {
  'line-1:0': { seen: 2, misses: 1, due: now - 1000, intervalDays: 0, lastResult: 'miss' },
  'line-1:2': { seen: 1, misses: 0, due: now + 86400000, intervalDays: 1, lastResult: 'good' },
  'line-2:1': { seen: 1, misses: 0, due: now - 2000, intervalDays: 0, lastResult: 'miss' },
};
const dueLineIds = new Set(Object.entries(moveMemory).filter(([, item]) => item.due <= now).map(([key]) => key.slice(0, key.lastIndexOf(':'))));
check(dueLineIds.has('line-1'), 'individuele zet maakt de variant herhaalbaar');
check(dueLineIds.has('line-2'), 'vervallen individuele zet maakt tweede variant herhaalbaar');
check(!dueLineIds.has('line-3'), 'niet-vervallen zetten maken geen variant herhaalbaar');

// 8. Backup contract: shape, round-trip, and malformed records must be rejected by validation.
const backup = {
  app: 'RepertoireLab', version: 2, exportedAt: new Date().toISOString(),
  lines: [{ id: 'line-1', repertoireId: 'rep-1', name: 'Schots', color: 'Wit', moves: branchA.pgn(), tags: ['Open spel'], note: '', due: 0, seen: 0 }],
  repertoires: [{ id: 'rep-1', name: 'Wit repertoire', color: 'Wit', createdAt: now }],
  activeRepertoireId: 'rep-1', missedMoves: { 'line-1': 1 },
  moveMemory: { 'line-1:0': { seen: 2, misses: 1, due: now, intervalDays: 0, lastResult: 'miss' } },
  engineLineAudits: { 'line-1': { moves: branchA.pgn(), depth: 12, analyzedAt: now, findings: [{ ply: 3, san: 'Nf3', bestMove: 'Nc3', lossCp: 100, status: 'Mogelijk onnauwkeurig' }] } },
};
const serialized = JSON.stringify(backup);
const restoredBackup = JSON.parse(serialized);
equal(restoredBackup.lines[0].moves, backup.lines[0].moves, 'back-up bewaart PGN');
equal(restoredBackup.repertoires[0].color, 'Wit', 'back-up bewaart repertoirekleur');
equal(restoredBackup.activeRepertoireId, 'rep-1', 'back-up bewaart actieve repertoire-id');
equal(restoredBackup.moveMemory['line-1:0'].misses, 1, 'back-up bewaart individuele zetfouten');
equal(restoredBackup.engineLineAudits['line-1'].findings[0].lossCp, 100, 'back-up bewaart Stockfish-evaluatie');
throws(() => validateBackup({ ...backup, engineLineAudits: { 'line-1': { moves: 'bad', depth: 99, analyzedAt: now, findings: [] } } }), 'ongeldige Stockfish-back-updata wordt afgewezen');
equal(gameFromPgn(restoredBackup.lines[0].moves).fen(), branchA.fen(), 'herstelde PGN moet dezelfde positie opleveren');
check(!('lines' in JSON.parse('{}')), 'lege JSON is geen geldige back-up');
check(!Array.isArray(restoredBackup.lines) || restoredBackup.lines.every(line => typeof line.id === 'string' && typeof line.moves === 'string'), 'back-upregels hebben vereiste velden');

// 9. State consistency guards: empty variants, broken FEN, and turn ownership.
check(gameFromPgn('').history().length === 0, 'lege PGN mag geen zetten opleveren');
const empty = new Chess();
equal(empty.history().length, 0, 'lege beginstelling bevat geen gespeelde zetten');
equal(empty.turn(), 'w', 'beginstelling begint met wit');
check(new Chess().moves().includes('e4'), 'beginstelling biedt e4 aan');
check(!new Chess().moves().includes('e5'), 'beginstelling biedt geen zwarte zet aan wit');
equal(new Chess().fen(), 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', 'begin-FEN moet exact kloppen');

// 10. Test the exact scheduling and PGN-splitting modules imported by the application.
const fixedNow = 1_800_000_000_000;
const firstGood = scheduleMoveResult(undefined, true, fixedNow);
equal(firstGood.seen, 1, 'eerste correcte zet telt als gezien');
equal(firstGood.misses, 0, 'eerste correcte zet heeft geen fout');
equal(firstGood.intervalDays, 1, 'eerste correcte zet komt na een dag terug');
equal(firstGood.due, fixedNow + 86_400_000, 'eerste correcte zet krijgt correcte vervaldatum');
const repeatedGood = scheduleMoveResult({ seen: 4, misses: 2, due: 0, intervalDays: 5, lastResult: 'miss' }, true, fixedNow);
equal(repeatedGood.intervalDays, 9, 'goede zet vergroot interval met factor 1,8 en afronding');
equal(repeatedGood.misses, 2, 'goede zet wist historische fouten niet');
const miss = scheduleMoveResult(firstGood, false, fixedNow);
equal(miss.seen, 2, 'foute zet telt als poging');
equal(miss.misses, 1, 'foute zet verhoogt foutenteller');
equal(miss.intervalDays, 0, 'foute zet reset interval');
equal(miss.due, fixedNow + 300_000, 'foute zet komt na vijf minuten terug');
equal(miss.lastResult, 'miss', 'foute zet wordt als fout gemarkeerd');
const firstLine = scheduleLineResult({ seen: 0, intervalDays: 0 }, true, 0, fixedNow);
equal(firstLine.intervalDays, 1, 'eerste bekende variant krijgt een dag');
const secondLine = scheduleLineResult({ seen: 1, intervalDays: 1 }, true, 0, fixedNow);
equal(secondLine.intervalDays, 2, 'tweede bekende variant verdubbelt interval');
const shakyLine = scheduleLineResult({ seen: 8, intervalDays: 21 }, true, 1, fixedNow);
equal(shakyLine.intervalDays, 1, 'recente individuele fouten verkorten variantinterval');
const forgottenLine = scheduleLineResult({ seen: 3, intervalDays: 5 }, false, 0, fixedNow);
equal(forgottenLine.due, fixedNow + 300_000, 'niet onthouden variant komt na vijf minuten terug');
const gradeAgain = scheduleLineGrade({ seen: 2, intervalDays: 3 }, 'again', 0, fixedNow);
equal(gradeAgain.intervalDays, 0, 'Opnieuw reset de herhaalinterval');
equal(gradeAgain.due, fixedNow + 300_000, 'Opnieuw plant een korte herhaling na vijf minuten');
equal(gradeAgain.seen, 3, 'elke beoordeling telt als trainingsbeurt');
const gradeHard = scheduleLineGrade({ seen: 4, intervalDays: 10 }, 'hard', 0, fixedNow);
equal(gradeHard.intervalDays, 12, 'Moeilijk vergroot het interval voorzichtig');
const gradeGood = scheduleLineGrade({ seen: 4, intervalDays: 10 }, 'good', 0, fixedNow);
equal(gradeGood.intervalDays, 18, 'Goed vergroot het interval met factor 1,8');
const gradeEasy = scheduleLineGrade({ seen: 4, intervalDays: 10 }, 'easy', 0, fixedNow);
equal(gradeEasy.intervalDays, 25, 'Makkelijk vergroot het interval met factor 2,5');
const gradeEasyFirst = scheduleLineGrade(undefined, 'easy', 0, fixedNow);
equal(gradeEasyFirst.intervalDays, 4, 'een nieuw makkelijk item krijgt vier dagen');
const gradeHardWithErrors = scheduleLineGrade({ seen: 5, intervalDays: 20 }, 'hard', 2, fixedNow);
equal(gradeHardWithErrors.intervalDays, 1, 'recente zetfouten beperken het interval van Moeilijk');
const cappedGrade = scheduleLineGrade({ seen: 12, intervalDays: 100 }, 'easy', 0, fixedNow);
equal(cappedGrade.intervalDays, 120, 'interval heeft een veilige bovengrens');
throws(() => scheduleLineGrade(undefined, 'unknown', 0, fixedNow), 'onbekende beoordeling wordt afgewezen');
check(isDue(undefined, fixedNow), 'ontbrekende vervaldatum wordt als direct verschuldigd behandeld');
check(isDue(0, fixedNow), 'nulvervaldatum wordt als direct verschuldigd behandeld');
check(isDue(fixedNow - 1, fixedNow), 'verlopen datum is verschuldigd');
check(!isDue(fixedNow + 1, fixedNow), 'toekomstige datum is niet verschuldigd');
equal(selectDueOwnPly(6, 'Wit', { 'x:0': { due: fixedNow + 100 }, 'x:2': { due: fixedNow - 1 } }, 'x', fixedNow + 50, fixedNow), 2, 'wit herhaalt eerste eigen zet die verschuldigd is');
equal(selectDueOwnPly(6, 'Zwart', { 'x:1': { due: fixedNow - 1 } }, 'x', fixedNow + 50, fixedNow), 1, 'zwart herhaalt eerste eigen zet die verschuldigd is');
equal(selectDueOwnPly(6, 'Wit', {}, 'x', fixedNow - 1, fixedNow), 0, 'verlopen hele variant start vanaf begin');
equal(selectDueOwnPly(6, 'Wit', {}, 'x', fixedNow + 100, fixedNow), 0, 'geen vervallen zet valt terug op beginstelling');

const customTrainingStartFen = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 12';
const customTrainingPgn = '[Event "Custom-FEN board training"]\n[SetUp "1"]\n[FEN "' + customTrainingStartFen + '"]\n\n12... c5 13. Nf3 *';
const customTrainingLine = loadTrainingLine(customTrainingPgn);
equal(customTrainingLine.startTurn, 'b', 'custom-FEN-training bewaart zwart aan zet');
equal(new Chess(customTrainingLine.startFen).fen(), customTrainingStartFen, 'custom-FEN-training begint vanaf de opgegeven stelling en zetnummer');
equal(customTrainingLine.san[0], 'c5', 'eerste custom-FEN-zet wordt vanuit de opgegeven stelling geparsed');
check(isOwnTrainingPly(0, 'Zwart', customTrainingLine.startTurn), 'zwart krijgt de eerste zet wanneer de custom FEN zwart aan zet heeft');
check(!isOwnTrainingPly(0, 'Wit', customTrainingLine.startTurn), 'wit krijgt niet ten onrechte de eerste zwarte zet');
check(isOwnTrainingPly(1, 'Wit', customTrainingLine.startTurn), 'wit krijgt de volgende zet na een custom-FEN-start met zwart aan zet');
check(!isOwnTrainingPly(1, 'Zwart', customTrainingLine.startTurn), 'zwart krijgt niet de witte antwoordzet');
equal(
  selectDueOwnPly(2, 'Wit', { 'custom-line:1': { due: fixedNow - 1 } }, 'custom-line', fixedNow + 100, fixedNow, customTrainingLine.startTurn),
  1,
  'zetherhaling vindt de vervallen witte zet op ply 1 na een zwarte custom-FEN-start',
);
equal(
  selectDueOwnPly(2, 'Zwart', { 'custom-line:0': { due: fixedNow - 1 } }, 'custom-line', fixedNow + 100, fixedNow, customTrainingLine.startTurn),
  0,
  'zetherhaling vindt de vervallen zwarte zet op ply 0 na een zwarte custom-FEN-start',
);
const customTrainingReplay = new Chess(customTrainingLine.startFen);
customTrainingReplay.move(customTrainingLine.san[0]);
equal(customTrainingReplay.turn(), 'w', 'na de eerste zwarte custom-FEN-trainingszet is wit aan zet');
equal(customTrainingReplay.fen().split(' ')[5], '13', 'na de zwarte zet wordt het FEN-fullmove-nummer verhoogd');
const standardTrainingLine = loadTrainingLine('1. e4 e5 *');
equal(standardTrainingLine.startTurn, 'w', 'standaard PGN-training behoudt wit als beginzijde');
check(isOwnTrainingPly(0, 'Wit', standardTrainingLine.startTurn), 'standaard PGN-training blijft bij wit op ply 0 beginnen');
check(isOwnTrainingPly(1, 'Zwart', standardTrainingLine.startTurn), 'standaard PGN-training blijft bij zwart op ply 1 beginnen');


const extraFsrsFirst = scheduleFsrsMoveResult(undefined, true, fixedNow);
equal(extraFsrsFirst.seen, 1, 'FSRS telt de eerste correcte zet');
equal(extraFsrsFirst.misses, 0, 'FSRS bewaart nul fouten bij een correcte zet');
check(Number.isFinite(extraFsrsFirst.due) && extraFsrsFirst.due > fixedNow, 'FSRS plant een toekomstige vervaldatum');
check(Number.isFinite(extraFsrsFirst.fsrsCard.due), 'FSRS-kaart wordt JSON-veilig als timestamp opgeslagen');
const extraFsrsMiss = scheduleFsrsMoveResult(extraFsrsFirst, false, fixedNow + 1000);
equal(extraFsrsMiss.seen, 2, 'FSRS telt een volgende poging');
equal(extraFsrsMiss.misses, 1, 'FSRS verhoogt fouten na een misser');
equal(extraFsrsMiss.lastResult, 'miss', 'FSRS markeert een misser');
check(extraFsrsMiss.due <= fixedNow + 1000 + 10 * 60_000, 'FSRS plant een misser op korte termijn');
const extraFsrsLineAgain = scheduleFsrsLineGrade(undefined, 'again', fixedNow);
equal(extraFsrsLineAgain.seen, 1, 'FSRS telt een eerste beoordeling van een variant');
equal(extraFsrsLineAgain.lastGrade, 'again', 'FSRS bewaart de beoordeling van de variant');
check(Number.isFinite(extraFsrsLineAgain.fsrsCard.due), 'FSRS-variantkaart bewaart de vervaldatum');
const extraFsrsLineGood = scheduleFsrsLineGrade(extraFsrsLineAgain, 'good', fixedNow + 60_000);
equal(extraFsrsLineGood.seen, 2, 'FSRS herstelt kaartstatus bij een volgende beoordeling');
check(extraFsrsLineGood.fsrsCard.last_review === fixedNow + 60_000, 'FSRS bewaart het tijdstip van de laatste beoordeling');
throws(() => scheduleFsrsLineGrade(undefined, 'unknown', fixedNow), 'FSRS weigert onbekende beoordelingen');

const qualityCheckLine = [{ id: 'qualityCheck', name: 'Testlijn', color: 'Wit', moves: '1. e4 e5 2. Nf3 Nc6', note: 'Plan' }];
const qualityCheck = calculateRepertoireQuality(qualityCheckLine, {
  'qualityCheck:0': { seen: 4, misses: 1, due: fixedNow },
  'qualityCheck:2': { seen: 4, misses: 1, due: fixedNow },
}, {
  qualityCheck: { moves: qualityCheckLine[0].moves, findings: [{ lossCp: 0 }, { lossCp: 100 }, { lossCp: null }] },
}, { qualityCheck: { games: 100, white: 40, draws: 30, black: 30 } });
equal(qualityCheck.effectivenessGames, 100, 'effectiviteit gebruikt het aantal echte databasepartijen');
equal(qualityCheck.practicalRate, 55, 'effectiviteit berekent resultaat voor de repertoirekleur inclusief halve remises');
equal(qualityCheck.effectivenessScore, 66, 'effectiviteitsscore schaalt het gemeten praktijkresultaat');
equal(qualityCheck.auditedMoves, 2, 'soundness negeert niet-vergelijkbare enginezetten');
equal(qualityCheck.averageLossCp, 50, 'soundness berekent gemiddelde evaluatieverlies');
equal(qualityCheck.soundnessScore, 69, 'soundness-score weerspiegelt gemiddeld engineverlies');
equal(qualityCheck.recallRate, 75, 'leerbaarheid gebruikt trainingsnauwkeurigheid');
equal(qualityCheck.reviewAttempts, 8, 'leerbaarheid telt trainingspogingen');
check(qualityCheck.learnabilityScore >= 1 && qualityCheck.learnabilityScore <= 99, 'leerbaarheid blijft binnen de weergegeven scoregrenzen');
const noQualityDataCheck = calculateRepertoireQuality(qualityCheckLine, {}, {}, {});
equal(noQualityDataCheck.effectivenessScore, null, 'geen praktijkdata levert geen verzonnen effectiviteitsscore');
equal(noQualityDataCheck.soundnessScore, null, 'geen engine-audit levert geen verzonnen soundness-score');
check(noQualityDataCheck.learnabilityScore !== null, 'leerbaarheid kan als structurele schatting worden getoond zonder trainingsdata');

const gameOne = '[Event "Game one"]\n\n1. e4 e5 2. Nf3 Nc6 1-0';
const gameTwo = '[Event "Game two"]\n[Site "Club"]\n\n1. d4 d5 0-1';
const splitCollection = splitPgnCollection(gameOne + '\n\n' + gameTwo);
equal(splitCollection.length, 2, 'PGN-verzameling wordt op Event-header gesplitst');
check(splitCollection[0].includes('Game one') && splitCollection[1].includes('Game two'), 'splitsen behoudt partijvolgorde en headers');
equal(splitPgnCollection('   ').length, 0, 'lege PGN levert geen partijen op');
equal(splitPgnCollection('1. e4 e5').length, 1, 'PGN zonder Event-header blijft één invoer');
equal(splitPgnCollection(gameOne).length, 1, 'één PGN-partij blijft één invoer');
const noEventCollection = '1. e4 e5 2. Nf3 Nc6 1-0\n[Site "Club"]\n[White "A"]\n[Black "B"]\n\n1. d4 d5 0-1';
equal(splitPgnCollection(noEventCollection).length, 2, 'PGN zonder Event-tags wordt op voltooide partijgrens gesplitst');
check(splitPgnCollection(noEventCollection)[1].includes('[White "A"]'), 'splitsen zonder Event behoudt de volgende partijheaders');
equal(splitPgnCollection('[Event "Eén"]\n[White "A"]\n[Black "B"]\n\n1. e4 e5 *').length, 1, 'meerdere headers binnen één partij worden niet gesplitst');

// 11. Exercise the exact backup validator used by the restore UI.
const checkedBackup = validateBackup(backup);
equal(checkedBackup.lines.length, 1, 'validator accepteert geldige variant');
equal(checkedBackup.repertoires.length, 1, 'validator accepteert geldig repertoire');
equal(checkedBackup.activeRepertoireId, 'rep-1', 'validator bewaart geldig actieve repertoire');
equal(checkedBackup.moveMemory['line-1:0'].misses, 1, 'validator bewaart herhalingsgegevens');
throws(() => validateBackup({ lines: [backup.lines[0], backup.lines[0]] }), 'dubbele variant-ID wordt afgewezen');
throws(() => validateBackup({ ...backup, lines: [{ ...backup.lines[0], moves: '1. e4 Qh9' }] }), 'ongeldige PGN in back-up wordt afgewezen');
throws(() => validateBackup({ ...backup, repertoires: [{ ...backup.repertoires[0] }, { ...backup.repertoires[0] }] }), 'dubbele repertoire-ID wordt afgewezen');
throws(() => validateBackup({ ...backup, missedMoves: { broken: -1 } }), 'negatieve foutenteller wordt afgewezen');
throws(() => validateBackup({ ...backup, moveMemory: { broken: { seen: -1, misses: 0, due: 0, intervalDays: 0 } } }), 'negatieve geheugenwaarde wordt afgewezen');
throws(() => validateBackup({ lines: [{ ...backup.lines[0], color: 'Paars' }] }), 'onbekende kleur wordt afgewezen');
const fallbackBackup = validateBackup({ ...backup, activeRepertoireId: 'missing-id' });
equal(fallbackBackup.activeRepertoireId, 'rep-1', 'ongeldige actieve repertoirekeuze valt terug op bestaand repertoire');
const emptyBackup = validateBackup({ lines: [], repertoires: [] });
equal(emptyBackup.lines.length, 0, 'lege maar geldige back-up kan worden hersteld');
equal(emptyBackup.activeRepertoireId, '', 'lege back-up heeft geen actief repertoire');

const coverageSample = [
  { san: 'Nf6', uci: 'g8f6', white: 20, draws: 30, black: 50 },
  { san: 'Nc6', uci: 'b8c6', white: 90, draws: 80, black: 130 },
  { san: 'd6', uci: 'd7d6', white: 2, draws: 4, black: 5 },
  { san: 'e6', uci: 'e7e6', white: 10, draws: 5, black: 5 },
];
const rankedCoverage = rankCoverageMoves(coverageSample);
equal(rankedCoverage.length, 3, 'coverage toont maximaal drie vervolgen boven de minimumsteekproef');
equal(rankedCoverage[0].san, 'Nc6', 'coverage sorteert op grootste partijsteekproef');
equal(rankedCoverage[0].games, 300, 'coverage telt alle partijresultaten op');
equal(rankedCoverage[2].san, 'e6', 'coverage neemt de grens van twintig partijen mee');
equal(rankCoverageMoves(coverageSample, 40, 1)[0].san, 'Nc6', 'coverage ondersteunt eigen drempel en limiet');

equal(rankCoverageMoves(null).length, 0, 'ongeldige invoer geeft geen suggesties');

const dashboardMetrics = calculateRepertoireMetrics([
  { id: 'a', name: 'Hoofdvariant', moves: '1. e4 e5 2. Nf3 Nc6 3. Bb5', note: 'Plan' },
  { id: 'b', name: 'Italiaans', moves: '1. e4 e5 2. Nf3 Nc6 3. Bc4', note: '' },
  { id: 'invalid', moves: '1. e4 Qh9', note: 'Ongeldig' },
], {
  'a:0': { seen: 4, misses: 1, due: 100 },
  'a:2': { seen: 2, misses: 0, due: 9_000_000_000_000 },
  'unknown:0': { seen: 100, misses: 0, due: 0 },
}, 1_000, {
  a: { moves: '1. e4 e5 2. Nf3 Nc6 3. Bb5', findings: [{ lossCp: 0 }, { lossCp: 100 }, { lossCp: null }, { lossCp: 220 }] },
  b: { moves: 'stale line', findings: [{ lossCp: 0 }] },
});
equal(dashboardMetrics.validLines, 2, 'dashboard sluit ongeldige lijnen uit');
equal(dashboardMetrics.moveCount, 10, 'dashboard telt halve zetten uit geldige lijnen');
equal(dashboardMetrics.uniquePositions, 5, 'dashboard dedupliceert gedeelde stellingen');
equal(dashboardMetrics.branchingPositions, 1, 'dashboard vindt een stelling met meerdere vervolgen');
equal(dashboardMetrics.notedLines, 1, 'dashboard telt alleen lijnen met een plan');
equal(dashboardMetrics.noteCoverage, 50, 'dashboard berekent plannotities-dekking');
equal(dashboardMetrics.totalAttempts, 6, 'dashboard negeert trainingsdata van onbekende lijnen');
equal(dashboardMetrics.totalMisses, 1, 'dashboard telt historische fouten veilig');
equal(dashboardMetrics.accuracy, 83, 'dashboard berekent nauwkeurigheid uit pogingen');
equal(dashboardMetrics.dueMoves, 1, 'dashboard telt vervallen individuele zetten');
equal(dashboardMetrics.engineAuditMoves, 4, 'dashboard telt alleen analyses van ongewijzigde lijnen');
equal(dashboardMetrics.engineComparableMoves, 3, 'dashboard sluit niet-vergelijkbare enginezetten uit');
equal(dashboardMetrics.engineConsistency, 33, 'dashboard berekent beperkte engineconsistentie transparant');
equal(dashboardMetrics.engineOutliers, 1, 'dashboard telt grote engine-afwijkingen');
equal(calculateRepertoireMetrics([{ id: 'a', moves: '1. e4 e5' }], {}, 1_000).engineConsistency, null, 'geen engine-score zonder geldige screening');
equal(calculateRepertoireMetrics([], {}).accuracy, null, 'dashboard toont geen verzonnen nauwkeurigheid zonder pogingen');


// 12. Game review: identify the first concrete repertoire deviation.
const savedLines = [
  { id: 'main', name: 'Open Spaans', color: 'Wit', moves: '1. e4 e5 2. Nf3 Nc6 3. Bb5' },
  { id: 'italian', name: 'Italiaans', color: 'Wit', moves: '1. e4 e5 2. Nf3 Nc6 3. Bc4' },
];
const deviatingGame = '[Event "Testpartij"]\n[White "Speler"]\n[Black "Tegenstander"]\n[Result "*"]\n\n1. e4 e5 2. Nf3 d6 3. d4 *';
const review = analyzeGameAgainstRepertoire(deviatingGame, savedLines);
equal(review.players, 'Speler – Tegenstander', 'review gebruikt partijheaders');
equal(review.matchedPlies, 3, 'review vindt de langste gedeelde zettenprefix');
equal(review.firstDeviation?.ply, 3, 'review markeert de eerste afwijkende halve zet');
equal(review.firstDeviation?.san, 'd6', 'review toont de daadwerkelijk gespeelde afwijkende zet');
equal(review.firstDeviation?.expectedMoves.join(','), 'Nc6', 'review toont de opgeslagen antwoorden');
check(review.summary.includes('eerste afwijking bij 2... d6'), 'review maakt afwijking begrijpelijk met zetnummer');
const coveredGame = analyzeGameAgainstRepertoire('1. e4 e5 2. Nf3 Nc6 3. Bc4', savedLines);
equal(coveredGame.firstDeviation, null, 'een volledige match tot het einde van de partij heeft geen afwijking');
check(coveredGame.summary.includes('Italiaans'), 'review herkent welke repertoirelijn gevolgd is');
const uncoveredGame = analyzeGameAgainstRepertoire('1. e4 e5 2. Nf3', [{ name: 'Korte lijn', color: 'Wit', moves: '1. e4 e5' }]);
equal(uncoveredGame.firstDeviation?.kind, 'gap', 'review herkent wanneer een gespeelde voortzetting buiten de opgeslagen lijn valt');
check(uncoveredGame.summary.includes('2. Nf3'), 'gapmelding gebruikt het juiste PGN-zetnummer voor de afwijkende zet');
const transpositionReview = analyzeGameAgainstRepertoire(
  '1. g3 d5 2. Nf3 Nf6 3. Bg2 g6 4. O-O',
  [{ id: 'fianchetto', name: 'Fianchetto-opbouw', color: 'Wit', moves: '1. Nf3 d5 2. g3 Nf6 3. Bg2 g6 4. O-O' }],
);
equal(transpositionReview.firstDeviation, null, 'review herkent een transpositie met andere zettenvolgorde');
equal(transpositionReview.transpositionCount, 3, 'review registreert de halve zetten tot de transpositie');
check(transpositionReview.summary.includes('transpositie herkend'), 'review benoemt de transpositie in het verslag');

const longTranspositionReview = analyzeGameAgainstRepertoire(
  '1. g3 g6 2. f3 f6 3. e3 e6 4. d3 d6 5. c3 c6 6. b3 b6 7. a3 a6 8. Nh3 *',
  [{ id: 'pawn-order', name: 'Pionnen in a-tot-g-volgorde', color: 'Wit', moves: '1. a3 a6 2. b3 b6 3. c3 c6 4. d3 d6 5. e3 e6 6. f3 f6 7. g3 g6 8. Nh3 *' }],
);
equal(longTranspositionReview.firstDeviation, null, 'review herkent een transpositie na meer dan twaalf halve zetten');
equal(longTranspositionReview.transpositionCount, 14, 'review telt alle veertien halve zetten van de lange transpositie');
equal(longTranspositionReview.matchedPlies, 1, 'review hervat repertoirematching na de lange transpositie');
throws(() => analyzeGameAgainstRepertoire('geen geldige PGN', savedLines), 'review weigert een partij zonder geldige zetten');

// 13. Custom-FEN PGNs must branch from their declared starting position, not the standard root.
const customStartFen = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
const customFenPgn = '[Event "Custom start"]\n[SetUp "1"]\n[FEN "' + customStartFen + '"]\n\n1... c5 *';
const customFenTree = buildRepertoireTree([
  { id: 'custom-fen-line', name: 'Siciliaans vanaf FEN', moves: customFenPgn },
]);
equal(customFenTree.validLines, 1, 'PGN met custom FEN wordt als geldige variant verwerkt');
equal(customFenTree.invalidLines, 0, 'PGN met custom FEN veroorzaakt geen replayfout');
const customFenMoves = getRepertoireContinuations(customFenTree, customStartFen);
check(customFenMoves.some(move => move.san === 'c5'), 'custom-FEN-stelling toont de opgeslagen vervolgzet');
check(!getRepertoireContinuations(customFenTree, new Chess().fen()).some(move => move.san === 'c5'), 'custom-FEN-variant vervuilt de standaard beginstelling niet');

// 14. Identical board placement with different castling rights must not be merged as a transposition.
const customFenNoCastling = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b - - 0 1';
const castlingRightsTree = buildRepertoireTree([
  { id: 'fen-castling', name: 'FEN met rokaderechten', moves: '[SetUp "1"]\n[FEN "' + customStartFen + '"]\n\n1... c5 *' },
  { id: 'fen-no-castling', name: 'FEN zonder rokaderechten', moves: '[SetUp "1"]\n[FEN "' + customFenNoCastling + '"]\n\n1... e5 *' },
]);
const withCastlingMoves = getRepertoireContinuations(castlingRightsTree, customStartFen);
const withoutCastlingMoves = getRepertoireContinuations(castlingRightsTree, customFenNoCastling);
check(withCastlingMoves.some(move => move.san === 'c5'), 'custom-FEN-stelling met rokaderechten behoudt eigen vervolgzetten');
check(!withCastlingMoves.some(move => move.san === 'e5'), 'stelling met rokaderechten neemt geen zet uit andere FEN over');
check(withoutCastlingMoves.some(move => move.san === 'e5'), 'custom-FEN-stelling zonder rokaderechten behoudt eigen vervolgzetten');
check(!withoutCastlingMoves.some(move => move.san === 'c5'), 'stelling zonder rokaderechten neemt geen zet uit andere FEN over');


// 15. Transposition analysis must replay custom-FEN games from their declared start.
const afterE4Fen = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
const fenTranspositions = analyzeTranspositions([
  { id: 'standard-e4-e5', name: 'Standaard e4-e5', moves: '1. e4 e5' },
  { id: 'custom-after-e4', name: 'Vanaf FEN na e4', moves: `[SetUp "1"]
[FEN "${afterE4Fen}"]

1... e5 *` },
]);
const customFenAfterE5 = new Chess(afterE4Fen);
play(customFenAfterE5, 'e5', 'custom-FEN-transpositie');
const sharedFenPosition = fenTranspositions.find(item => item.fen === positionKey(customFenAfterE5));
check(sharedFenPosition, 'transpositie-analyse neemt de custom-FEN-voortzetting mee');
equal(sharedFenPosition.paths, 2, 'standaard- en custom-FEN-route naar dezelfde stelling worden als twee paden herkend');
check(sharedFenPosition.names.includes('Vanaf FEN na e4'), 'transpositie-analyse bewaart de naam van de custom-FEN-variant');

const customRootTranspositions = analyzeTranspositions([
  { id: 'standard-reaches-custom-root', name: 'Via standaard e4', moves: '1. e4' },
  {
    id: 'custom-root-starts-here',
    name: 'Custom start na e4',
    moves: `[SetUp "1"]\n[FEN "${afterE4Fen}"]\n\n1... e5 *`,
  },
]);
const emptyRootTranspositions = analyzeTranspositions([
  { id: 'standard-reaches-empty-root', name: 'Via standaard e4', moves: '1. e4' },
  { id: 'empty-custom-root', name: 'Lege custom-FEN-lijn', moves: `[SetUp "1"]\n[FEN "${afterE4Fen}"]\n\n*` },
]);
check(
  !emptyRootTranspositions.some(item => item.fen === positionKey(new Chess(afterE4Fen))),
  'lege custom-FEN-lijn telt niet als tweede repertoirepad',
);
const customRootPosition = customRootTranspositions.find(item => item.fen === positionKey(new Chess(afterE4Fen)));
check(customRootPosition, 'transpositie-analyse neemt een custom-FEN-startpositie op wanneer een andere variant die bereikt');
equal(customRootPosition.paths, 2, 'custom-FEN-start en standaardroute tellen als twee verschillende zettenreeksen');
check(
  customRootPosition.names.includes('Via standaard e4') && customRootPosition.names.includes('Custom start na e4'),
  'transpositie-overzicht bewaart beide varianten bij een custom-FEN-starttranspositie',
);
const customRootMoveTree = buildRepertoireMoveTree([
  { id: 'standard-reaches-custom-root', name: 'Via standaard e4', moves: '1. e4' },
  {
    id: 'custom-root-starts-here',
    name: 'Custom start na e4',
    moves: `[SetUp "1"]\n[FEN "${afterE4Fen}"]\n\n1... e5 *`,
  },
]);
const customRootMoveTreeRoot = customRootMoveTree.roots.find(root => !root.isStandard);
equal(
  customRootMoveTreeRoot?.positionKey,
  canonicalPositionKey(afterE4Fen),
  'custom-FEN-wortel gebruikt dezelfde positie-identiteit als de gedeelde repertoiregraaf',
);
const customRootMoveTreeGraph = buildRepertoireTree([
  { id: 'standard-reaches-custom-root', name: 'Via standaard e4', moves: '1. e4' },
  {
    id: 'custom-root-starts-here',
    name: 'Custom start na e4',
    moves: `[SetUp "1"]\n[FEN "${afterE4Fen}"]\n\n1... e5 *`,
  },
]);
const customRootGraphNode = customRootMoveTreeGraph.nodes.find(node => node.key === customRootMoveTreeRoot?.positionKey);
equal(customRootGraphNode?.pathCount, 2, 'custom-FEN-wortel kan de twee inkomende zettenreeksen tonen in de zetboom');

// 16. Different custom-FEN roots that converge after king moves remain distinct paths.
const rightsRootFen = 'r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1';
const noRightsRootFen = 'r3k2r/8/8/8/8/8/8/R3K2R w - - 0 1';
const convergingCustomLines = [
  {
    id: 'custom-rights-root',
    name: 'Custom start with castling rights',
    moves: `[SetUp "1"]\n[FEN "${rightsRootFen}"]\n\n1. Kd2 Kd7 2. Ke1 Ke8 3. Ra2 *`,
  },
  {
    id: 'custom-no-rights-root',
    name: 'Custom start without castling rights',
    moves: `[SetUp "1"]\n[FEN "${noRightsRootFen}"]\n\n1. Kd2 Kd7 2. Ke1 Ke8 3. Ra2 *`,
  },
];
const convergedPosition = new Chess(rightsRootFen);
for (const san of ['Kd2', 'Kd7', 'Ke1', 'Ke8', 'Ra2']) play(convergedPosition, san, 'custom-FEN convergence ' + san);
const convergingTree = buildRepertoireTree(convergingCustomLines);
const convergedNode = convergingTree.nodes.find(node => node.key === positionKey(convergedPosition));
check(convergedNode, 'custom-FEN routes create their converged position node');
equal(convergedNode.pathCount, 2, 'tree counts distinct custom-FEN roots even when their SAN paths match');
const convergedSummary = analyzeTranspositions(convergingCustomLines)
  .find(item => item.fen === positionKey(convergedPosition));
check(convergedSummary, 'transposition analysis includes the converged custom-FEN position');
equal(convergedSummary.paths, 2, 'transposition analysis distinguishes different FEN roots with identical SAN paths');


 
// 16b. En-passant FEN metadata distinguishes positions only when a legal capture exists.
const uncapturableEpFen = 'rnbqkbnr/ppp1pppp/8/3p4/8/8/PPPPPPPP/RNBQKBNR w KQkq d6 0 2';
const uncapturableNoEpFen = 'rnbqkbnr/ppp1pppp/8/3p4/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 2';
equal(
  canonicalPositionKey(uncapturableEpFen),
  canonicalPositionKey(uncapturableNoEpFen),
  'onbruikbaar en-passant-doelveld verandert de positie-identiteit niet',
);

const legalEpFen = '4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 1';
const legalEpNoRightFen = '4k3/8/8/3pP3/8/8/8/4K3 w - - 0 1';
const legalEpGame = new Chess(legalEpFen);
check(
  legalEpGame.moves({ verbose: true }).some(move => move.flags.includes('e')),
  'een werkelijk legale en-passantslag blijft beschikbaar',
);
check(
  canonicalPositionKey(legalEpFen) !== canonicalPositionKey(legalEpNoRightFen),
  'een legaal en-passantrecht blijft onderdeel van de positie-identiteit',
);

const pinnedEpFen = '4r1k1/8/8/3pP3/8/8/8/4K3 w - d6 0 1';
const pinnedEpNoRightFen = '4r1k1/8/8/3pP3/8/8/8/4K3 w - - 0 1';
const pinnedEpGame = new Chess(pinnedEpFen);
check(
  !pinnedEpGame.moves({ verbose: true }).some(move => move.flags.includes('e')),
  'een en-passantslag die de koning blootstelt is niet legaal',
);
equal(
  canonicalPositionKey(pinnedEpFen),
  canonicalPositionKey(pinnedEpNoRightFen),
  'een gepind pionnenpaar creëert geen vals en-passantonderscheid',
);

const uncapturableEpTree = buildRepertoireTree([
  {
    id: 'ep-marker-root',
    name: 'Onbruikbare en-passantmarker',
    moves: `[SetUp "1"]\n[FEN "${uncapturableEpFen}"]\n\n1. a3 *`,
  },
  {
    id: 'no-ep-marker-root',
    name: 'Zonder en-passantmarker',
    moves: `[SetUp "1"]\n[FEN "${uncapturableNoEpFen}"]\n\n1. h3 *`,
  },
]);
const uncapturableEpMoves = getRepertoireContinuations(uncapturableEpTree, uncapturableEpFen);
check(
  uncapturableEpMoves.some(move => move.san === 'a3') && uncapturableEpMoves.some(move => move.san === 'h3'),
  'repertoireboom deelt een root wanneer het en-passantdoelveld niet tot een legale zet leidt',
);

const legalEpTree = buildRepertoireTree([
  {
    id: 'legal-ep-root',
    name: 'Legale en-passantslag',
    moves: `[SetUp "1"]\n[FEN "${legalEpFen}"]\n\n1. exd6 *`,
  },
  {
    id: 'no-legal-ep-root',
    name: 'Geen en-passantrecht',
    moves: `[SetUp "1"]\n[FEN "${legalEpNoRightFen}"]\n\n1. e6 *`,
  },
]);
const legalEpContinuations = getRepertoireContinuations(legalEpTree, legalEpFen);
const noEpContinuations = getRepertoireContinuations(legalEpTree, legalEpNoRightFen);
check(
  legalEpContinuations.some(move => move.san === 'exd6') && !legalEpContinuations.some(move => move.san === 'e6'),
  'repertoireboom behoudt de legale en-passantslag in de juiste root',
);
check(
  noEpContinuations.some(move => move.san === 'e6') && !noEpContinuations.some(move => move.san === 'exd6'),
  'repertoireboom voegt geen en-passantslag toe als het recht ontbreekt',
);

const epTranspositionLines = [
  {
    id: 'ep-transposition-a',
    name: 'Route met onbruikbare en-passantmarker',
    moves: `[SetUp "1"]\n[FEN "${uncapturableEpFen}"]\n\n1. a3 h6 2. h3 *`,
  },
  {
    id: 'ep-transposition-b',
    name: 'Route zonder en-passantmarker',
    moves: `[SetUp "1"]\n[FEN "${uncapturableNoEpFen}"]\n\n1. h3 h6 2. a3 *`,
  },
];
const epTranspositionEnd = new Chess(uncapturableNoEpFen);
for (const san of ['a3', 'h6', 'h3']) play(epTranspositionEnd, san, 'en-passant-transpositie ' + san);
const epTranspositionSummary = analyzeTranspositions(epTranspositionLines)
  .find(item => item.fen === canonicalPositionKey(epTranspositionEnd));
check(epTranspositionSummary, 'transpositieanalyse herkent convergerende routes met en zonder onbruikbare EP-marker');
equal(epTranspositionSummary.paths, 2, 'transpositieanalyse telt beide zettenvolgordes bij dezelfde legale stelling');

// 17. Game review must start both the played game and repertoire lines from their PGN FEN.
const customFenReviewStart = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 12';
const customFenReview = analyzeGameAgainstRepertoire(
  `[Event "Custom-FEN review"]
[SetUp "1"]
[FEN "${customFenReviewStart}"]

12... d5 *`,
  [{
    id: 'custom-review-line',
    name: 'Zwart speelt ...e5',
    moves: `[SetUp "1"]
[FEN "${customFenReviewStart}"]

12... e5 *`,
  }],
);
equal(customFenReview.firstDeviation?.ply, 0, 'custom-FEN-review vindt de afwijking vanaf de juiste beginstelling');
equal(customFenReview.firstDeviation?.side, 'Zwart', 'custom-FEN-review gebruikt de kleur aan zet uit de FEN');
equal(customFenReview.firstDeviation?.expectedMoves.join(','), 'e5', 'custom-FEN-review toont de opgeslagen zwarte voortzetting');
check(customFenReview.summary.includes('12... d5 (Zwart)'), 'custom-FEN-review behoudt het FEN-zetnummer in het verslag');

const customFenReviewTransposition = analyzeGameAgainstRepertoire(
  '1. e4 e5 *',
  [{
    id: 'custom-review-transposition',
    name: 'Zwart vanaf FEN na e4',
    moves: `[SetUp "1"]
[FEN "${customStartFen}"]

1... e5 *`,
  }],
);
equal(customFenReviewTransposition.firstDeviation, null, 'game review herkent een standaardpartij die naar een custom-FEN-repertoirepositie transponeert');
equal(customFenReviewTransposition.matchedPlies, 1, 'game review vervolgt na de transpositie met de opgeslagen zet');
equal(customFenReviewTransposition.transpositionCount, 1, 'game review telt de zetten tot de custom-FEN-transpositie');

// 18. Game review must use legal-position identity for en-passant metadata.
const uncapturableEpReview = analyzeGameAgainstRepertoire(
  `[SetUp "1"]
[FEN "${uncapturableNoEpFen}"]

2. a3 *`,
  [{
    id: 'review-uncapturable-ep',
    name: 'Zelfde stelling met onbruikbare EP-marker',
    moves: `[SetUp "1"]
[FEN "${uncapturableEpFen}"]

2. a3 *`,
  }],
);
equal(uncapturableEpReview.firstDeviation, null, 'game review matcht dezelfde legale stelling ondanks een onbruikbare en-passantmarker');
equal(uncapturableEpReview.matchedPlies, 1, 'game review vervolgt de repertoirematch na canonieke EP-normalisatie');

const pinnedEpReview = analyzeGameAgainstRepertoire(
  `[SetUp "1"]
[FEN "${pinnedEpNoRightFen}"]

1. a3 *`,
  [{
    id: 'review-pinned-ep',
    name: 'Zelfde stelling met gepinde EP-pion',
    moves: `[SetUp "1"]
[FEN "${pinnedEpFen}"]

1. a3 *`,
  }],
);
equal(pinnedEpReview.firstDeviation, null, 'game review behandelt een door penning illegale en-passantslag als niet-bestaand recht');

const legalEpReview = analyzeGameAgainstRepertoire(
  `[SetUp "1"]
[FEN "${legalEpNoRightFen}"]

1. e6 *`,
  [{
    id: 'review-legal-ep',
    name: 'Legale en-passantslag beschikbaar',
    moves: `[SetUp "1"]
[FEN "${legalEpFen}"]

1. exd6 *`,
  }],
);
equal(legalEpReview.firstDeviation?.kind, 'gap', 'game review houdt een werkelijk legaal en-passantrecht positioneel onderscheidend');
equal(legalEpReview.firstDeviation?.ply, 0, 'verschillende EP-rechten worden al bij de startstelling onderscheiden');


console.log('RepertoireLab uitgebreide regressietests geslaagd: ' + checks + ' controles, ' + examples.length + ' repertoirevoorbeelden.');
