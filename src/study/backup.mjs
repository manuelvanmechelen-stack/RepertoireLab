import { Chess } from 'chess.js';

function isRecord(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function strictPgn(pgn) {
  const game = new Chess();
  game.loadPgn(pgn);
  const history = game.history({ verbose: true });
  if (!history.length) throw new Error('bevat geen zetten');
  return history.map(move => move.color);
}

export function validateBackup(raw) {
  if (!isRecord(raw) || !Array.isArray(raw.lines)) throw new Error('Dit bestand is geen geldige RepertoireLab-back-up.');
  const lineIds = new Set();
  const lineMoveColors = new Map();
  const validFsrsTimestamp = value => Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000;
  const validFsrsCard = value => isRecord(value) && validFsrsTimestamp(value.due) &&
    (value.last_review === null || validFsrsTimestamp(value.last_review)) && Number.isFinite(value.stability) && value.stability >= 0 &&
    Number.isFinite(value.difficulty) && value.difficulty >= 0 && Number.isFinite(value.scheduled_days) && value.scheduled_days >= 0 &&
    (value.last_review === null
      ? value.stability === 0 && value.difficulty === 0 && value.scheduled_days === 0
      : value.stability > 0 && value.difficulty >= 1 && value.difficulty <= 10);
  const lines = raw.lines.map((item, index) => {
    if (!isRecord(item) || typeof item.id !== 'string' || !item.id.trim() || typeof item.name !== 'string' || !item.name.trim() ||
      typeof item.moves !== 'string' || !['Wit', 'Zwart'].includes(item.color) ||
      !Array.isArray(item.tags) || !item.tags.every(tag => typeof tag === 'string') || typeof item.note !== 'string') {
      throw new Error('Variant ' + (index + 1) + ' heeft ongeldige gegevens. Er is niets gewijzigd.');
    }
    if (lineIds.has(item.id)) throw new Error('Dubbel variant-ID gevonden: ' + item.id + '. Er is niets gewijzigd.');
    lineIds.add(item.id);
    if (item.fsrsCard !== undefined && !validFsrsCard(item.fsrsCard)) {
      throw new Error('Ongeldige FSRS-gegevens in variant: ' + item.name + '. Er is niets gewijzigd.');
    }
    try { lineMoveColors.set(item.id, strictPgn(item.moves)); } catch { throw new Error('Ongeldige of lege zetten in variant: ' + item.name + '. Er is niets gewijzigd.'); }
    return {
      id: item.id, name: item.name, moves: item.moves, color: item.color, tags: item.tags,
      note: item.note, repertoireId: typeof item.repertoireId === 'string' && item.repertoireId.trim() ? item.repertoireId : undefined,
      due: item.due === undefined ? 0 : (validFsrsTimestamp(item.due) ? item.due : (() => { throw new Error('Ongeldige vervaldatum in variant: ' + item.name + '. Er is niets gewijzigd.'); })()),
      seen: Number.isFinite(item.seen) && item.seen >= 0 ? item.seen : 0,
      intervalDays: Number.isFinite(item.intervalDays) && item.intervalDays >= 0 ? item.intervalDays : undefined,
      fsrsCard: validFsrsCard(item.fsrsCard) ? item.fsrsCard : undefined,
    };
  });
  const rawReps = Array.isArray(raw.repertoires) ? raw.repertoires : [];
  const repIds = new Set();
  const repertoires = rawReps.map((item, index) => {
    if (!isRecord(item) || typeof item.id !== 'string' || !item.id.trim() || typeof item.name !== 'string' || !item.name.trim() ||
      !['Wit', 'Zwart'].includes(item.color)) throw new Error('Repertoire ' + (index + 1) + ' heeft ongeldige gegevens. Er is niets gewijzigd.');
    if (repIds.has(item.id)) throw new Error('Dubbel repertoire-ID gevonden: ' + item.id + '. Er is niets gewijzigd.');
    repIds.add(item.id);
    return { id: item.id, name: item.name, color: item.color, createdAt: Number.isFinite(item.createdAt) && item.createdAt >= 0 ? item.createdAt : Date.now() };
  });
  const repertoiresById = new Map(repertoires.map(item => [item.id, item]));
  for (const line of lines) {
    if (!line.repertoireId) continue; // Legacy backups may omit ownership and are migrated separately.
    const repertoire = repertoiresById.get(line.repertoireId);
    if (!repertoire) throw new Error('Variant ' + line.name + ' verwijst naar een onbekend repertoire. Er is niets gewijzigd.');
    if (repertoire.color !== line.color) throw new Error('Variant ' + line.name + ' heeft een andere kleur dan het gekoppelde repertoire. Er is niets gewijzigd.');
  }
  const validCounterMap = value => isRecord(value) && Object.entries(value).every(([key, count]) => key.length > 0 && typeof count === 'number' && Number.isFinite(count) && count >= 0);
  const validMemoryMap = value => isRecord(value) && Object.entries(value).every(([key, entry]) =>
    key.length > 0 && isRecord(entry) && Number.isFinite(entry.seen) && entry.seen >= 0 &&
    Number.isFinite(entry.misses) && entry.misses >= 0 && validFsrsTimestamp(entry.due) &&
    Number.isFinite(entry.intervalDays) && entry.intervalDays >= 0 &&
    (entry.lastResult === undefined || entry.lastResult === 'good' || entry.lastResult === 'miss') &&
    (entry.fsrsCard === undefined || validFsrsCard(entry.fsrsCard)));
  if (raw.missedMoves !== undefined && !validCounterMap(raw.missedMoves)) throw new Error('De foutenteller in deze back-up is ongeldig.');
  if (raw.moveMemory !== undefined && !validMemoryMap(raw.moveMemory)) throw new Error('De herhalingsgegevens in deze back-up zijn ongeldig.');
  for (const key of Object.keys(raw.moveMemory ?? {})) {
    const separator = key.lastIndexOf(':');
    const lineId = separator > 0 ? key.slice(0, separator) : '';
    const plyText = separator > 0 ? key.slice(separator + 1) : '';
    const line = lines.find(item => item.id === lineId);
    const ply = /^\d+$/.test(plyText) ? Number(plyText) : Number.NaN;
    if (!line || !Number.isSafeInteger(ply) || ply < 0 || ply >= (lineMoveColors.get(lineId)?.length ?? 0) ||
      lineMoveColors.get(lineId)[ply] !== (line.color === 'Wit' ? 'w' : 'b')) {
      throw new Error('Een individuele herhalingskaart verwijst naar een onbekende variant of ongeldige zet. Er is niets gewijzigd.');
    }
  }
  const validEngineAuditMap = value => isRecord(value) && Object.entries(value).every(([key, audit]) =>
    key.length > 0 && isRecord(audit) && typeof audit.moves === 'string' &&
    Number.isInteger(audit.depth) && audit.depth >= 1 && audit.depth <= 30 &&
    Number.isFinite(audit.analyzedAt) && audit.analyzedAt >= 0 &&
    Array.isArray(audit.findings) && audit.findings.length <= 10 &&
    audit.findings.every(item => isRecord(item) && Number.isInteger(item.ply) && item.ply >= 1 &&
      typeof item.san === 'string' && typeof item.bestMove === 'string' && typeof item.status === 'string' &&
      (item.lossCp === null || (typeof item.lossCp === 'number' && Number.isFinite(item.lossCp) && item.lossCp >= 0))));
  if (raw.engineLineAudits !== undefined && !validEngineAuditMap(raw.engineLineAudits)) throw new Error('De opgeslagen Stockfish-analyses in deze back-up zijn ongeldig.');
  const activeRepertoireId = typeof raw.activeRepertoireId === 'string' && repertoires.some(item => item.id === raw.activeRepertoireId)
    ? raw.activeRepertoireId : repertoires[0]?.id ?? '';
  return {
    lines, repertoires, activeRepertoireId,
    missedMoves: raw.missedMoves ?? {}, moveMemory: raw.moveMemory ?? {},
    engineLineAudits: raw.engineLineAudits ?? {},
  };
}
