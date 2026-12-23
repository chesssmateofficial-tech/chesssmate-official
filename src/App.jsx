import React from 'react';
import { Chess } from 'chess.js';
import { AccountPanel, AuthPortal } from './AuthScreens.jsx';

const PIECES = { wp: '♙', wn: '♘', wb: '♗', wr: '♖', wq: '♕', wk: '♔', bp: '♟', bn: '♞', bb: '♝', br: '♜', bq: '♛', bk: '♚' };
const START_FEN = new Chess().fen();
const ENGINE_DEPTH = 12;
const REVIEW_DEPTH = 12;
const CLASSIFICATION_THRESHOLDS = Object.freeze({ inaccuracy: 50, mistake: 100, blunder: 200, interestingMaxLoss: 35, brilliantMinDepth: 12 });
const CLASSIFICATION_SYMBOLS = Object.freeze({ brilliant: '!!', good: '!', interesting: '!?', inaccuracy: '?!', mistake: '?', blunder: '??' });
const SAMPLE_PGN = `[Event "Italian Game Sample"]
[Site "ChessMate"]
[Date "2026.12.21"]
[White "Player One"]
[Black "Player Two"]
[Result "1/2-1/2"]

1. e4 e5 2. Nf3 Nc6 3. Bc4 Bc5 4. c3 Nf6 5. d4 exd4 6. cxd4 Bb4+ 7. Nc3 Nxe4 1/2-1/2`;

function makeBoard(game, cursor) {
  const board = new Chess(game.startFen || START_FEN);
  for (const move of game.moves.slice(0, cursor)) board.move({ from: move.from, to: move.to, promotion: move.promotion });
  return board;
}

function splitPgnGames(text) {
  const starts = [...text.matchAll(/^\s*(?=\[Event\s+")/gm)].map((match) => match.index);
  if (starts.length < 2) return [text];
  return starts.map((start, index) => text.slice(start, starts[index + 1] ?? text.length).trim()).filter(Boolean);
}

function parsePgnFile(text, fileName) {
  return splitPgnGames(text).map((pgn, index) => {
    const chess = new Chess();
    chess.loadPgn(pgn, { strict: true });
    const headers = chess.getHeaders();
    const moves = chess.history({ verbose: true });
    const result = headers.Result || '*';
    if (!moves.length) throw new Error(`Game ${index + 1} contains no moves.`);
    return {
      id: `${Date.now()}-${index}-${Math.random().toString(36).slice(2, 7)}`,
      name: headers.Event && headers.Event !== '?' ? headers.Event : `${fileName} · Game ${index + 1}`,
      white: headers.White && headers.White !== '?' ? headers.White : 'White',
      black: headers.Black && headers.Black !== '?' ? headers.Black : 'Black',
      date: headers.Date && headers.Date !== '????.??.??' ? headers.Date : '',
      result,
      completed: ['1-0', '0-1', '1/2-1/2'].includes(result) || chess.isGameOver(),
      startFen: moves[0]?.before || headers.FEN || START_FEN,
      moves,
      headers,
      annotations: {},
    };
  });
}

function whiteScore(analysis) {
  if (Number.isFinite(analysis.evaluation_cp)) return analysis.evaluation_cp;
  if (Number.isFinite(analysis.evaluation_mate)) return Math.sign(analysis.evaluation_mate) * Math.max(9000, 10000 - Math.abs(analysis.evaluation_mate));
  return 0;
}

function classifyMoves(moves, positionAnalyses) {
  const annotations = {};
  moves.forEach((move, index) => {
    const before = positionAnalyses[index];
    const after = positionAnalyses[index + 1];
    const beforeScore = before && whiteScore(before);
    const afterScore = after && whiteScore(after);
    if (!before || !after || !Number.isFinite(beforeScore) || !Number.isFinite(afterScore)
      || before.depth < 8 || after.depth < 8) return;
    const loss = move.color === 'w' ? beforeScore - afterScore : afterScore - beforeScore;
    const playedUci = `${move.from}${move.to}${move.promotion || ''}`;
    const beforeMate = before.evaluation_mate;
    const afterMate = after.evaluation_mate;
    const mateForMoverAfter = Number.isFinite(afterMate) && (move.color === 'w' ? afterMate > 0 : afterMate < 0);
    const mateForMoverBefore = Number.isFinite(beforeMate) && (move.color === 'w' ? beforeMate > 0 : beforeMate < 0);
    let type = null;
    if (before.depth >= CLASSIFICATION_THRESHOLDS.brilliantMinDepth && after.depth >= CLASSIFICATION_THRESHOLDS.brilliantMinDepth && mateForMoverAfter && !mateForMoverBefore) type = 'brilliant';
    else if (loss >= CLASSIFICATION_THRESHOLDS.blunder) type = 'blunder';
    else if (loss >= CLASSIFICATION_THRESHOLDS.mistake) type = 'mistake';
    else if (loss >= CLASSIFICATION_THRESHOLDS.inaccuracy) type = 'inaccuracy';
    else if (playedUci === before.best_move_uci) type = 'good';
    else if (before.candidates?.slice(1, 3).some((candidate) => candidate.best_move_uci === playedUci)
      && loss <= CLASSIFICATION_THRESHOLDS.interestingMaxLoss) type = 'interesting';
    if (type) annotations[index + 1] = { type, symbol: CLASSIFICATION_SYMBOLS[type], loss: Math.round(loss), before: beforeScore, after: afterScore };
  });
  return annotations;
}

function scoreLabel(analysis) {
  if (!analysis) return 'Unavailable';
  if (analysis.terminal && analysis.evaluation) return analysis.evaluation;
  if (Number.isFinite(analysis.evaluation_cp)) return `${analysis.evaluation_cp >= 0 ? '+' : ''}${(analysis.evaluation_cp / 100).toFixed(2)}`;
  if (Number.isFinite(analysis.evaluation_mate)) return analysis.evaluation_mate > 0 ? `#${analysis.evaluation_mate}` : `-#${Math.abs(analysis.evaluation_mate)}`;
  return analysis.evaluation || 'Unavailable';
}

function serializeGamePgn({ name, white, black, result, startFen, moves, headers = {} }) {
  const chess = new Chess(startFen || START_FEN);
  const metadata = { ...headers, Event: name || 'ChessMate game', White: white || 'White', Black: black || 'Black', Result: result || '*' };
  if (startFen && startFen !== START_FEN) { metadata.SetUp = '1'; metadata.FEN = startFen; }
  else { delete metadata.SetUp; delete metadata.FEN; }
  chess.header(...Object.entries(metadata).flat());
  for (const move of moves) chess.move({ from: move.from, to: move.to, ...(move.promotion ? { promotion: move.promotion } : {}) });
  return chess.pgn();
}

function newRecordId() {
  return globalThis.crypto?.randomUUID?.() || 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (char) => {
    const random = Math.floor(Math.random() * 16);
    return (char === 'x' ? random : (random & 0x3) | 0x8).toString(16);
  });
}

export default function App() {
  const [games, setGames] = React.useState([]);
  const [activeId, setActiveId] = React.useState(null);
  const [moves, setMoves] = React.useState([]);
  const [startFen, setStartFen] = React.useState(START_FEN);
  const [headers, setHeaders] = React.useState({});
  const [completed, setCompleted] = React.useState(false);
  const [cursor, setCursor] = React.useState(0);
  const [selectedSquare, setSelectedSquare] = React.useState(null);
  const [legalTargets, setLegalTargets] = React.useState([]);
  const [promotion, setPromotion] = React.useState(null);
  const [analysis, setAnalysis] = React.useState(null);
  const [analysisState, setAnalysisState] = React.useState('idle');
  const [analysisError, setAnalysisError] = React.useState('');
  const [reviewProgress, setReviewProgress] = React.useState(null);
  const [reviewMode, setReviewMode] = React.useState(false);
  const [liveAnalysisEnabled, setLiveAnalysisEnabled] = React.useState(true);
  const [analysisDepth, setAnalysisDepth] = React.useState(12);
  const [coachSettings, setCoachSettings] = React.useState({ explanation_level: 'beginner', ollama_url: 'http://127.0.0.1:11434', ollama_model: '' });
  const [coachResult, setCoachResult] = React.useState('');
  const [coachState, setCoachState] = React.useState('idle');
  const [coachError, setCoachError] = React.useState('');
  const [engineOpponent, setEngineOpponent] = React.useState(false);
  const [humanColor, setHumanColor] = React.useState('w');
  const [engineDifficulty, setEngineDifficulty] = React.useState(8);
  const [engineThinking, setEngineThinking] = React.useState(false);
  const [boardFlipped, setBoardFlipped] = React.useState(false);
  const [practiceResult, setPracticeResult] = React.useState('');
  const [view, setView] = React.useState('analysis');
  const [dashboardFilters, setDashboardFilters] = React.useState({ side: 'white', outcome: 'all', date_from: '', date_to: '' });
  const [dashboardData, setDashboardData] = React.useState(null);
  const [dashboardState, setDashboardState] = React.useState('idle');
  const [trainingData, setTrainingData] = React.useState({ mistakes: [], recommendations: [], progress: {} });
  const [trainingState, setTrainingState] = React.useState('idle');
  const [trainingExercise, setTrainingExercise] = React.useState(null);
  const [trainingFeedback, setTrainingFeedback] = React.useState('');
  const [reviewFilter, setReviewFilter] = React.useState('all');
  const [dragSource, setDragSource] = React.useState(null);
  const [dragPointer, setDragPointer] = React.useState(null);
  const [savedGames, setSavedGames] = React.useState([]);
  const [savedGameId, setSavedGameId] = React.useState(null);
  const [saveDialog, setSaveDialog] = React.useState(null);
  const [saveState, setSaveState] = React.useState('idle');
  const [historySearch, setHistorySearch] = React.useState('');
  const [showBestMoveArrow, setShowBestMoveArrow] = React.useState(true);
  const [backend, setBackend] = React.useState({ state: 'checking', label: 'Checking API' });
  const [notice, setNotice] = React.useState('');
  const [authReady, setAuthReady] = React.useState(false);
  const [authUser, setAuthUser] = React.useState(null);
  const [authGateOpen, setAuthGateOpen] = React.useState(true);
  const [authNotice, setAuthNotice] = React.useState('');
  const fileInput = React.useRef(null);
  const cursorRef = React.useRef(cursor);
  cursorRef.current = cursor;
  const practiceGenerationRef = React.useRef(0);
  const practiceInFlightRef = React.useRef(false);
  const latestPracticeRequestRef = React.useRef(null);
  const reviewSessionRef = React.useRef(0);
  const dragRef = React.useRef(null);
  const suppressClickRef = React.useRef(false);
  const engineQueueRef = React.useRef(Promise.resolve());
  const engineTurnRef = React.useRef(0);
  const fenRef = React.useRef('');
  const analysisDisplayGenerationRef = React.useRef(0);
  const dashboardGenerationRef = React.useRef(0);
  const savedGameIdRef = React.useRef(null);
  const savedGameNameRef = React.useRef('ChessMate practice');
  const saveQueueRef = React.useRef(Promise.resolve());
  const saveRevisionRef = React.useRef(0);
  const board = React.useMemo(() => makeBoard({ startFen, moves }, cursor), [startFen, moves, cursor]);
  const activeGame = games.find((game) => game.id === activeId);
  const practiceMode = activeId === null;
  const currentFen = board.fen();
  fenRef.current = currentFen;
  const lastMove = cursor > 0 ? moves[cursor - 1] : null;

  React.useEffect(() => {
    let alive = true;
    window.chessmate.health().then((result) => {
      if (alive) setBackend(result.ok ? { state: 'online', label: 'Engine API ready' } : { state: 'offline', label: result.error || 'API unavailable' });
    }).catch(() => alive && setBackend({ state: 'offline', label: 'API unavailable' }));
    return () => { alive = false; };
  }, []);

  React.useEffect(() => {
    let alive = true;
    window.chessmate.auth.me().then((user) => {
      if (!alive) return;
      setAuthUser(user);
      setAuthGateOpen(!user);
      setAuthReady(true);
    }).catch(() => {
      if (alive) { setAuthUser(null); setAuthGateOpen(true); setAuthReady(true); }
    });
    return () => { alive = false; };
  }, []);

  function enterAuthenticatedApp(user, message = '') {
    setAuthUser(user);
    setAuthGateOpen(false);
    setView('analysis');
    setAuthNotice(message);
  }

  async function logoutAccount() {
    let serverRevoked = false;
    try { serverRevoked = (await window.chessmate.auth.logout()).server_revoked; } catch {}
    setAuthUser(null);
    setView('analysis');
    setAuthNotice(serverRevoked
      ? 'Signed out. Your existing local games remain in the game library.'
      : 'Signed out on this device. The backend could not revoke the session, which will expire automatically.');
    setAuthGateOpen(true);
  }

  React.useEffect(() => {
    let alive = true;
    window.chessmate.settings.get().then((settings) => {
      if (alive) { setCoachSettings(settings); setAnalysisDepth(settings.analysis_depth || 12); setBoardFlipped(settings.board_orientation === 'black'); }
    }).catch(() => {});
    return () => { alive = false; };
  }, []);

  async function updateCoachSettings(patch) {
    const next = { ...coachSettings, ...patch };
    setCoachSettings(next);
    try { await window.chessmate.settings.save(next); }
    catch (error) { setCoachError(`Could not save settings: ${error.message}`); }
  }

  async function explainSelectedMove() {
    if (!selectedMove || !selectedBeforeAnalysis || !selectedAfterAnalysis) return;
    const beforeBoard = makeBoard({ startFen, moves }, cursor - 1);
    setCoachState('loading'); setCoachError(''); setCoachResult('');
    try {
      const response = await window.chessmate.coach.explain({
        fen: beforeBoard.fen(), played_move: selectedMove.san,
        best_move: selectedBeforeAnalysis.best_move, evaluation_before: scoreLabel(selectedBeforeAnalysis),
        evaluation_after: scoreLabel(selectedAfterAnalysis), classification: selectedAnnotation?.type || '',
        principal_variation: selectedBeforeAnalysis.principal_variation || [], level: coachSettings.explanation_level || 'beginner',
      });
      setCoachResult(response.explanation); setCoachState('ready');
    } catch (error) { setCoachError(error.message); setCoachState('error'); }
  }

  const refreshSavedGames = React.useCallback(async () => {
    try { setSavedGames(await window.chessmate.games.list()); }
    catch (error) { setNotice(`Game history unavailable: ${error.message}`); }
  }, []);

  React.useEffect(() => { void refreshSavedGames(); }, [refreshSavedGames]);

  React.useEffect(() => {
    if (view === 'dashboard') void loadDashboard(dashboardFilters);
  }, [view, dashboardFilters.side, dashboardFilters.outcome, dashboardFilters.date_from, dashboardFilters.date_to]);

  React.useEffect(() => { if (view === 'training') void loadTraining(); }, [view]);

  function invalidatePracticeAnalysis() {
    practiceGenerationRef.current += 1;
    latestPracticeRequestRef.current = null;
  }

  function clearAnalysis() { analysisDisplayGenerationRef.current += 1; setAnalysis(null); setAnalysisError(''); setAnalysisState('idle'); }

  function openGame(game, startReview = false, recordId = null) {
    invalidatePracticeAnalysis();
    reviewSessionRef.current += 1;
    savedGameIdRef.current = recordId;
    savedGameNameRef.current = game.name || 'ChessMate practice';
    setPracticeResult('');
    setSavedGameId(recordId);
    setReviewFilter('all'); setTrainingExercise(null); setTrainingFeedback('');
    setActiveId(game.id); setMoves(game.moves); setStartFen(game.startFen); setHeaders(game.headers); setCompleted(game.completed); setCursor(0);
    setSelectedSquare(null); setLegalTargets([]); setPromotion(null); setReviewProgress(null); setReviewMode(startReview && game.completed); setNotice('');
    if (game.positionAnalyses) { setAnalysis(game.positionAnalyses[0] || null); setAnalysisError(''); setAnalysisState('ready'); }
    else clearAnalysis();
  }

  async function importPgn(file) {
    if (!file) return;
    try {
      const imported = parsePgnFile(await file.text(), file.name);
      setGames((current) => [...current, ...imported]);
      openGame(imported[0], imported[0].completed);
      setNotice(`${imported.length} ${imported.length === 1 ? 'game' : 'games'} imported from ${file.name}.`);
    } catch (error) { setNotice(`Could not import PGN: ${error.message}`); }
    finally { if (fileInput.current) fileInput.current.value = ''; }
  }

  function commitMove(from, to, promote = undefined) {
    const nextBoard = makeBoard({ startFen, moves }, cursor);
    const move = nextBoard.move({ from, to, ...(promote ? { promotion: promote } : {}) });
    if (!move) return;
    invalidatePracticeAnalysis();
    const nextMoves = [...moves.slice(0, cursor), move];
    if (activeId) setGames((current) => current.map((game) => {
      if (game.id !== activeId) return game;
      const { annotations, evaluations, positionAnalyses, ...edited } = game;
      return edited;
    }));
    const ended = practiceMode && nextBoard.isGameOver();
    const result = nextBoard.isCheckmate() ? (move.color === 'w' ? '1-0' : '0-1') : ended ? '1/2-1/2' : '*';
    if (trainingExercise && cursor === 0) {
      const playedUci = `${move.from}${move.to}${move.promotion || ''}`;
      const correct = playedUci === trainingExercise.best_move_uci;
      setTrainingFeedback(correct ? `Correct. ${move.san} matches Stockfish’s best move.` : `Stockfish’s best move was ${trainingExercise.best_move} (${trainingExercise.best_move_uci}); you played ${move.san}.`);
      window.chessmate.training.saveAttempt({ source_game_id: trainingExercise.source_game_id, ply: trainingExercise.ply,
        fen: trainingExercise.fen, target_uci: trainingExercise.best_move_uci, played_uci: playedUci })
        .then(() => void loadTraining()).catch((error) => setTrainingFeedback(`Move compared with Stockfish. Could not save progress: ${error.message}`));
    }
    setMoves(nextMoves); setCursor(nextMoves.length); setCompleted(ended); setPracticeResult(ended ? (result === '1/2-1/2' ? 'Draw' : `${result === '1-0' ? 'White' : 'Black'} wins`) : ''); setHeaders((current) => ({ ...current, Result: result }));
    setSelectedSquare(null); setLegalTargets([]); setPromotion(null); setDragSource(null); clearAnalysis(); setReviewProgress(null);
    setNotice(practiceMode ? 'Practice move played. Live analysis will update for this position.' : 'Position edited. Engine review is available for completed PGN games only.');
  }

  function moveToSquare(from, to) {
    if (!from) return false;
    const choices = board.moves({ square: from, verbose: true }).filter((move) => move.to === to);
    if (!choices.length) return false;
    if (choices.some((move) => move.promotion)) setPromotion({ from, to });
    else commitMove(from, to);
    return true;
  }

  function selectSquare(square) {
    if (promotion || reviewMode) return;
    if (selectedSquare && legalTargets.includes(square)) {
      moveToSquare(selectedSquare, square);
    } else if (board.get(square)?.color === board.turn()) {
      const piece = board.get(square);
      setSelectedSquare(square); setLegalTargets(board.moves({ square, verbose: true }).map((move) => move.to));
    } else { setSelectedSquare(null); setLegalTargets([]); }
  }

  function startPointerMove(event, square) {
    const piece = board.get(square);
    if (reviewMode || event.button !== 0 || !piece || piece.color !== board.turn()) return;
    dragRef.current = { pointerId: event.pointerId, from: square, startX: event.clientX, startY: event.clientY, dragging: false, targets: [] };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function movePointerPiece(event) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (!drag.dragging) {
      if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < 5) return;
      drag.dragging = true;
      drag.targets = board.moves({ square: drag.from, verbose: true }).map((move) => move.to);
      const piece = board.get(drag.from);
      setDragSource(drag.from); setSelectedSquare(drag.from); setLegalTargets(drag.targets);
      setDragPointer({ x: event.clientX, y: event.clientY, glyph: PIECES[`${piece.color}${piece.type}`], color: piece.color });
    } else setDragPointer((current) => current ? { ...current, x: event.clientX, y: event.clientY } : current);
  }

  function finishPointerMove(event) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (drag.dragging) {
      const targetElement = document.elementFromPoint(event.clientX, event.clientY)?.closest('[data-square]');
      const targetSquare = targetElement?.getAttribute('data-square');
      suppressClickRef.current = true;
      window.setTimeout(() => { suppressClickRef.current = false; }, 0);
      if (targetSquare && drag.targets.includes(targetSquare)) moveToSquare(drag.from, targetSquare);
      setDragSource(null); setDragPointer(null); setSelectedSquare(null); setLegalTargets([]);
    }
    dragRef.current = null;
  }

  function cancelPointerMove() {
    dragRef.current = null;
    setDragSource(null); setDragPointer(null); setSelectedSquare(null); setLegalTargets([]);
  }

  function handleSquareClick(square) {
    if (suppressClickRef.current) { suppressClickRef.current = false; return; }
    selectSquare(square);
  }

  function navigate(nextCursor) {
    analysisDisplayGenerationRef.current += 1;
    const targetCursor = Math.max(0, Math.min(moves.length, nextCursor));
    setCursor(targetCursor); setSelectedSquare(null); setLegalTargets([]); setPromotion(null);
    if (reviewMode) {
      const positionAnalysis = activeGame?.positionAnalyses?.[targetCursor];
      if (positionAnalysis) { setAnalysis(positionAnalysis); setAnalysisError(''); setAnalysisState('ready'); }
    } else clearAnalysis();
  }

  function startNewPractice() {
    engineTurnRef.current += 1; setEngineThinking(false); setActiveId(null); setSavedGameId(null); savedGameIdRef.current = null;
    setMoves([]); setStartFen(START_FEN); setHeaders({}); setCompleted(false); setPracticeResult(''); setCursor(0); setBoardFlipped(false);
    setSelectedSquare(null); setLegalTargets([]); setPromotion(null); setTrainingExercise(null); setTrainingFeedback(''); clearAnalysis(); setReviewMode(false); setNotice('New standalone practice game started.');
  }

  function undoPracticeMove() {
    if (!practiceMode || !cursor) return;
    const plies = engineOpponent && cursor > 1 ? 2 : 1;
    setMoves(moves.slice(0, Math.max(0, cursor - plies))); setCursor(Math.max(0, cursor - plies));
    setCompleted(false); setPracticeResult(''); setHeaders((current) => ({ ...current, Result: '*' })); clearAnalysis();
  }

  function resignPractice() {
    if (!practiceMode || completed) return;
    const result = humanColor === 'w' ? '0-1' : '1-0';
    setCompleted(true); setPracticeResult(`${result === '1-0' ? 'White' : 'Black'} wins by resignation`);
    setHeaders((current) => ({ ...current, Result: result }));
    setNotice('Practice game resigned.');
  }

  async function requestAnalysis(fen, depth) {
    const pending = engineQueueRef.current.catch(() => undefined).then(async () => {
      const result = await window.chessmate.analyzePosition(fen, depth);
      if (!result.ok) throw new Error(result.error || 'Analysis request failed.');
      return result.analysis;
    });
    engineQueueRef.current = pending.then(() => undefined, () => undefined);
    return pending;
  }

  async function analyzeCurrent() {
    if (!completed) return;
    const generation = ++analysisDisplayGenerationRef.current;
    const fen = board.fen();
    setAnalysisState('loading'); setAnalysisError('');
    try {
      const result = await requestAnalysis(fen, ENGINE_DEPTH);
      if (generation === analysisDisplayGenerationRef.current) { setAnalysis(result); setAnalysisState('ready'); }
    } catch (error) {
      if (generation === analysisDisplayGenerationRef.current) { setAnalysisError(error.message); setAnalysisState('error'); }
    }
  }

  async function drainPracticeRequests() {
    if (practiceInFlightRef.current) return;
    const request = latestPracticeRequestRef.current;
    if (!request) return;
    latestPracticeRequestRef.current = null;
    practiceInFlightRef.current = true;
    try {
      const result = await requestAnalysis(request.fen, request.depth);
      if (request.generation === practiceGenerationRef.current) {
        setAnalysis(result); setAnalysisError(''); setAnalysisState('ready');
      }
    } catch (error) {
      if (request.generation === practiceGenerationRef.current) {
        setAnalysis(null); setAnalysisError(error.message); setAnalysisState('error');
      }
    } finally {
      practiceInFlightRef.current = false;
      if (latestPracticeRequestRef.current) void drainPracticeRequests();
    }
  }

  React.useEffect(() => {
    const generation = ++practiceGenerationRef.current;
    latestPracticeRequestRef.current = null;
    if (!practiceMode) return undefined;
    if (practiceResult) { setAnalysis(null); setAnalysisError(''); setAnalysisState('ready'); return undefined; }
    if (!liveAnalysisEnabled) {
      setAnalysis(null); setAnalysisError(''); setAnalysisState('idle');
      return undefined;
    }
    if (backend.state === 'checking') return undefined;
    if (backend.state === 'offline') {
      setAnalysis(null); setAnalysisError('FastAPI analysis backend is offline.'); setAnalysisState('error');
      return undefined;
    }
    if (board.isGameOver()) { setAnalysis(null); setAnalysisError(''); setAnalysisState('ready'); return undefined; }
    setAnalysis(null); setAnalysisError(''); setAnalysisState('loading');
    const timer = window.setTimeout(() => {
      latestPracticeRequestRef.current = { fen: currentFen, depth: analysisDepth, generation };
      void drainPracticeRequests();
    }, 300);
    return () => window.clearTimeout(timer);
  }, [practiceMode, practiceResult, liveAnalysisEnabled, analysisDepth, currentFen, backend.state]);

  React.useEffect(() => {
    const turnId = ++engineTurnRef.current;
    if (!practiceMode || !engineOpponent || board.turn() === humanColor || board.isGameOver() || practiceResult) {
      setEngineThinking(false);
      return undefined;
    }
    const positionFen = currentFen;
    setEngineThinking(true);
    const timer = window.setTimeout(async () => {
      try {
        const result = await requestAnalysis(positionFen, engineDifficulty);
        if (turnId !== engineTurnRef.current || fenRef.current !== positionFen) return;
        const uci = result.best_move_uci;
        const move = new Chess(positionFen).move({ from: uci.slice(0, 2), to: uci.slice(2, 4), ...(uci.length > 4 ? { promotion: uci[4] } : {}) });
        if (move) commitMove(move.from, move.to, move.promotion);
      } catch (error) {
        if (turnId === engineTurnRef.current) setNotice(`Engine move failed: ${error.message}`);
      } finally {
        if (turnId === engineTurnRef.current) setEngineThinking(false);
      }
    }, 180);
    return () => window.clearTimeout(timer);
  }, [practiceMode, engineOpponent, humanColor, engineDifficulty, currentFen, practiceResult, startFen, moves, cursor]);

  async function reviewGame() {
    if (!completed || !moves.length) return;
    analysisDisplayGenerationRef.current += 1;
    const session = ++reviewSessionRef.current;
    setAnalysisState('reviewing'); setAnalysisError(''); setReviewProgress({ done: 0, total: moves.length + 1 });
    try {
      const evaluations = [];
      const positionAnalyses = [];
      for (let index = 0; index <= moves.length; index += 1) {
        if (session !== reviewSessionRef.current) return;
        const position = makeBoard({ startFen, moves }, index);
        if (position.isCheckmate()) {
          // Stockfish has no principal variation after checkmate. Keep a terminal
          // score in the same white POV scale so the preceding move is classified.
          const whiteMated = position.turn() === 'w';
          evaluations.push(whiteMated ? -100000 : 100000);
          positionAnalyses.push({ evaluation: whiteMated ? '-#0' : '#0', evaluation_cp: whiteMated ? -100000 : 100000, evaluation_mate: null, evaluation_pov: 'white', depth: REVIEW_DEPTH, terminal: true, candidates: [] });
        } else if (position.isDraw()) {
          evaluations.push(0);
          positionAnalyses.push(null);
        } else {
          const positionAnalysis = await requestAnalysis(position.fen(), REVIEW_DEPTH);
          if (session !== reviewSessionRef.current) return;
          evaluations.push(whiteScore(positionAnalysis));
          positionAnalyses.push(positionAnalysis);
        }
        setReviewProgress({ done: index + 1, total: moves.length + 1 });
      }
      if (session !== reviewSessionRef.current) return;
      const annotations = classifyMoves(moves, positionAnalyses);
      const reviewData = { annotations, evaluations, position_analyses: positionAnalyses };
      setGames((current) => current.map((game) => game.id === activeId ? { ...game, annotations, evaluations, positionAnalyses } : game));
      await persistReviewData(reviewData);
      setAnalysis(positionAnalyses[cursorRef.current] || null);
      const counts = Object.values(annotations).reduce((acc, item) => ({ ...acc, [item.type]: (acc[item.type] || 0) + 1 }), {});
      setNotice(`Review complete: ${counts.inaccuracy || 0} inaccuracies, ${counts.mistake || 0} mistakes, ${counts.blunder || 0} blunders.`);
      setAnalysisState('ready');
    } catch (error) {
      if (session === reviewSessionRef.current) { setAnalysisError(error.message); setAnalysisState('error'); }
    } finally {
      if (session === reviewSessionRef.current) setReviewProgress(null);
    }
  }

  async function persistReviewData(reviewData) {
    const id = savedGameIdRef.current || newRecordId();
    savedGameIdRef.current = id; setSavedGameId(id);
    const payload = { ...currentSavePayload(activeGame?.name || savedGameNameRef.current, id), analysis: reviewData };
    const pending = saveQueueRef.current.catch(() => undefined).then(() => window.chessmate.games.save(payload));
    saveQueueRef.current = pending;
    const record = await pending;
    setSavedGames((current) => [record, ...current.filter((game) => game.id !== record.id)]);
    setGames((current) => current.map((game) => game.id === activeId ? { ...game, recordId: record.id } : game));
  }

  React.useEffect(() => {
    if (reviewMode && completed && moves.length && analysisState === 'idle') void reviewGame();
  }, [reviewMode, activeId]);

  function exitReview() {
    invalidatePracticeAnalysis();
    reviewSessionRef.current += 1;
    savedGameIdRef.current = null; savedGameNameRef.current = 'ChessMate practice'; setSavedGameId(null);
    setReviewMode(false); setActiveId(null); setMoves([]); setStartFen(START_FEN); setHeaders({}); setCompleted(false); setPracticeResult(''); setCursor(0);
    setSelectedSquare(null); setLegalTargets([]); setPromotion(null); setReviewProgress(null); clearAnalysis();
  }

  function currentSavePayload(name, id = savedGameIdRef.current) {
    const boardNow = makeBoard({ startFen, moves }, cursor);
    const gameName = (name || activeGame?.name || savedGameNameRef.current || 'ChessMate practice').trim();
    return {
      id,
      name: gameName,
      pgn: serializeGamePgn({ name: gameName, white: headers.White || activeGame?.white, black: headers.Black || activeGame?.black, result: completed ? headers.Result || activeGame?.result || '*' : '*', startFen, moves, headers }),
      current_fen: boardNow.fen(),
      cursor,
      analysis: activeGame?.positionAnalyses ? { annotations: activeGame.annotations || {}, evaluations: activeGame.evaluations || [], position_analyses: activeGame.positionAnalyses } : undefined,
    };
  }

  async function saveCurrentGame(name) {
    const id = savedGameIdRef.current || newRecordId();
    savedGameNameRef.current = name.trim();
    const revision = ++saveRevisionRef.current;
    savedGameIdRef.current = id; setSavedGameId(id); setSaveState('saving');
    const payload = currentSavePayload(name, id);
    try {
      const pending = saveQueueRef.current.catch(() => undefined).then(() => window.chessmate.games.save(payload));
      saveQueueRef.current = pending;
      const record = await pending;
      if (revision === saveRevisionRef.current) {
        setSavedGames((current) => [record, ...current.filter((game) => game.id !== record.id)]);
        setGames((current) => current.map((game) => game.id === activeId ? { ...game, name: record.name, recordId: record.id } : game));
        setSaveState('saved'); setSaveDialog(null); setNotice(`Saved “${record.name}”.`);
      }
      return record;
    } catch (error) { setSaveState('error'); setNotice(`Could not save game: ${error.message}`); throw error; }
  }

  React.useEffect(() => {
    if (!moves.length) return undefined;
    const revision = ++saveRevisionRef.current;
    if (!savedGameIdRef.current) savedGameIdRef.current = newRecordId();
    setSavedGameId(savedGameIdRef.current);
    const payload = currentSavePayload(activeGame?.name || savedGameNameRef.current || 'ChessMate practice', savedGameIdRef.current);
    saveQueueRef.current = saveQueueRef.current.catch(() => undefined).then(async () => {
      if (revision !== saveRevisionRef.current) return;
      try {
        const record = await window.chessmate.games.save(payload);
        if (revision === saveRevisionRef.current) {
          setSavedGames((current) => [record, ...current.filter((game) => game.id !== record.id)]);
          setGames((current) => current.map((game) => game.id === activeId ? { ...game, recordId: record.id, name: record.name } : game));
          setSaveState('saved');
        }
      } catch (error) {
        if (revision === saveRevisionRef.current) { setSaveState('error'); setNotice(`Automatic save failed: ${error.message}`); }
      }
    });
    return undefined;
  }, [moves, cursor, startFen, headers, completed, activeId]);

  async function openSavedGame(record) {
    try {
      const saved = await window.chessmate.games.load(record.id);
      const game = parsePgnFile(saved.pgn, `${saved.name}.pgn`)[0];
      if (saved.analysis?.position_analyses) {
        game.annotations = saved.analysis.annotations || {};
        game.evaluations = saved.analysis.evaluations || [];
        game.positionAnalyses = saved.analysis.position_analyses;
      }
      game.name = saved.name; game.recordId = saved.id; savedGameNameRef.current = saved.name;
      setGames((current) => [...current.filter((entry) => entry.id !== game.id), game]);
      openGame(game, saved.status === 'completed', saved.id);
      setCursor(Math.max(0, Math.min(game.moves.length, saved.cursor)));
    } catch (error) { setNotice(`Could not open saved game: ${error.message}`); }
  }

  async function renameSavedGame(record) {
    const name = window.prompt('Rename saved game', record.name);
    if (!name?.trim()) return;
    try {
      const updated = await window.chessmate.games.rename(record.id, name.trim());
      setSavedGames((current) => current.map((game) => game.id === updated.id ? updated : game));
      if (savedGameIdRef.current === updated.id) savedGameNameRef.current = updated.name;
      if (savedGameIdRef.current === updated.id) setGames((current) => current.map((game) => game.id === activeId ? { ...game, name: updated.name } : game));
    } catch (error) { setNotice(`Could not rename game: ${error.message}`); }
  }

  async function deleteSavedGame(record) {
    if (!window.confirm(`Delete “${record.name}” from game history?`)) return;
    try {
      await window.chessmate.games.remove(record.id);
      setSavedGames((current) => current.filter((game) => game.id !== record.id));
      if (savedGameIdRef.current === record.id) { savedGameIdRef.current = null; setSavedGameId(null); }
    } catch (error) { setNotice(`Could not delete game: ${error.message}`); }
  }

  async function exportCurrentPgn() {
    try {
      const pgn = serializeGamePgn({ name: activeGame?.name || 'ChessMate practice', white: headers.White || activeGame?.white, black: headers.Black || activeGame?.black, result: completed ? headers.Result || activeGame?.result || '*' : '*', startFen, moves, headers });
      const blobUrl = URL.createObjectURL(new Blob([pgn], { type: 'application/x-chess-pgn' }));
      const anchor = document.createElement('a'); anchor.href = blobUrl; anchor.download = `${(activeGame?.name || 'ChessMate game').replace(/[^a-z0-9-_ ]/gi, '').trim() || 'ChessMate game'}.pgn`;
      anchor.click(); URL.revokeObjectURL(blobUrl);
    } catch (error) { setNotice(`Could not export PGN: ${error.message}`); }
  }

  async function exportSavedPgn(record) {
    try {
      const saved = await window.chessmate.games.load(record.id);
      const blobUrl = URL.createObjectURL(new Blob([saved.pgn], { type: 'application/x-chess-pgn' }));
      const anchor = document.createElement('a'); anchor.href = blobUrl; anchor.download = `${record.name.replace(/[^a-z0-9-_ ]/gi, '').trim() || 'ChessMate game'}.pgn`;
      anchor.click(); URL.revokeObjectURL(blobUrl);
    } catch (error) { setNotice(`Could not export PGN: ${error.message}`); }
  }

  function loadSample() {
    try {
      const game = parsePgnFile(SAMPLE_PGN, 'Italian Game Sample.pgn')[0];
      setGames((current) => [...current, game]); openGame(game, game.completed); setNotice('Sample completed game loaded.');
    } catch (error) { setNotice(`Could not load sample game: ${error.message}`); }
  }

  async function loadDashboard(filters = dashboardFilters) {
    const generation = ++dashboardGenerationRef.current;
    setDashboardState('loading');
    try { const data = await window.chessmate.dashboard.get(filters); if (generation === dashboardGenerationRef.current) { setDashboardData(data); setDashboardState('ready'); } }
    catch (error) { if (generation === dashboardGenerationRef.current) { setDashboardState('error'); setNotice(`Dashboard unavailable: ${error.message}`); } }
  }

  async function loadTraining() {
    setTrainingState('loading');
    try { setTrainingData(await window.chessmate.training.get()); setTrainingState('ready'); }
    catch (error) { setTrainingState('error'); setNotice(`Training data unavailable: ${error.message}`); }
  }

  async function refreshRecommendations() {
    setTrainingState('loading');
    try {
      await window.chessmate.training.refreshRecommendations();
      setTrainingData(await window.chessmate.training.get()); setTrainingState('ready');
    } catch (error) { setTrainingState('error'); setNotice(`Could not refresh recommendations: ${error.message}`); }
  }

  async function setRecommendationStatus(recommendation, status) {
    try {
      const updated = await window.chessmate.training.setRecommendationStatus(recommendation.id, status);
      setTrainingData((current) => ({ ...current, recommendations: current.recommendations.map((item) => item.id === updated.id ? updated : item) }));
    } catch (error) { setNotice(`Could not update training progress: ${error.message}`); }
  }

  function practiceSavedMistake(mistake) {
    invalidatePracticeAnalysis(); engineTurnRef.current += 1; reviewSessionRef.current += 1;
    savedGameIdRef.current = null; setSavedGameId(null); savedGameNameRef.current = `Practice · ${mistake.game}`;
    setActiveId(null); setMoves([]); setStartFen(mistake.fen); setHeaders({ Event: `Practice · ${mistake.game}`, White: 'White', Black: 'Black', Result: '*' });
    setCompleted(false); setPracticeResult(''); setCursor(0); setReviewMode(false); setSelectedSquare(null); setLegalTargets([]); setPromotion(null);
    setEngineOpponent(false); setHumanColor(mistake.side === 'black' ? 'b' : 'w'); setBoardFlipped(mistake.side === 'black');
    setReviewFilter('all');
    setTrainingExercise(mistake); setTrainingFeedback(''); setView('analysis'); clearAnalysis(); setNotice(`Practice position loaded from ${mistake.game}, move ${mistake.move_number}. The saved game is unchanged.`);
  }

  function retryTrainingExercise() {
    if (!trainingExercise) return;
    engineTurnRef.current += 1; invalidatePracticeAnalysis(); savedGameIdRef.current = null; setSavedGameId(null);
    setMoves([]); setCursor(0); setCompleted(false); setPracticeResult(''); setHeaders({ Event: `Practice · ${trainingExercise.game}`, White: 'White', Black: 'Black', Result: '*' });
    setTrainingFeedback(''); clearAnalysis(); setNotice('Try the saved position again.');
  }

  async function practiceSelectedMistake() {
    if (!selectedMove || !selectedBeforeAnalysis?.best_move_uci || !activeGame) return;
    try {
      let sourceGameId = activeGame.recordId || savedGameIdRef.current;
      if (!sourceGameId) sourceGameId = (await saveCurrentGame(activeGame.name)).id;
      practiceSavedMistake({ source_game_id: sourceGameId, game: activeGame.name, ply: cursor, move_number: Math.ceil(cursor / 2),
        side: selectedMove.color === 'w' ? 'white' : 'black', fen: makeBoard({ startFen, moves }, cursor - 1).fen(),
        played: selectedMove.san, best_move: selectedBeforeAnalysis.best_move, best_move_uci: selectedBeforeAnalysis.best_move_uci,
        classification: selectedAnnotation?.type || 'reviewed move', loss_cp: selectedAnnotation?.loss || 0 });
    } catch (error) { setNotice(`Could not start mistake practice: ${error.message}`); }
  }

  function jumpToReviewError(direction) {
    const targets = Object.entries(activeGame?.annotations || {}).filter(([, annotation]) => {
      const errorType = ['inaccuracy', 'mistake', 'blunder'].includes(annotation.type);
      return errorType && (reviewFilter === 'all' || annotation.type === reviewFilter);
    }).map(([ply]) => Number(ply)).sort((a, b) => a - b);
    const target = direction > 0 ? targets.find((ply) => ply > cursor) : [...targets].reverse().find((ply) => ply < cursor);
    if (target) navigate(target); else setNotice(direction > 0 ? 'No later matching mistake.' : 'No earlier matching mistake.');
  }

  const arrowUci = showBestMoveArrow ? analysis?.best_move_uci : null;
  const arrowFromFile = arrowUci ? arrowUci.charCodeAt(0) - 97 : 0;
  const arrowFromRank = arrowUci ? 8 - Number(arrowUci[1]) : 0;
  const arrowToFile = arrowUci ? arrowUci.charCodeAt(2) - 97 : 0;
  const arrowToRank = arrowUci ? 8 - Number(arrowUci[3]) : 0;
  const bestDestination = arrowUci ? arrowUci.slice(2, 4) : null;
  const squareButtons = [];
  const rows = board.board();
  for (let rank = 0; rank < 8; rank += 1) for (let file = 0; file < 8; file += 1) {
    const square = `${'abcdefgh'[file]}${8 - rank}`;
    const piece = rows[rank][file];
    const isLast = lastMove && (lastMove.from === square || lastMove.to === square);
    const isTarget = legalTargets.includes(square);
    squareButtons.push(<button key={square} type="button" data-square={square} aria-label={`${square}${piece ? ` ${piece.color === 'w' ? 'white' : 'black'} ${piece.type}` : ''}`} className={`square ${dragSource === square ? 'drag-origin' : ''} ${(rank + file) % 2 === 0 ? 'light' : 'dark'} ${isLast ? 'last' : ''} ${selectedSquare === square ? 'selected' : ''} ${isTarget ? 'legal-destination' : ''} ${square === bestDestination ? 'best-destination' : ''} ${board.isCheck() && piece?.type === 'k' && piece.color === board.turn() ? 'in-check' : ''}`} onClick={() => handleSquareClick(square)} onPointerDown={(event) => startPointerMove(event, square)} onPointerMove={movePointerPiece} onPointerUp={finishPointerMove} onPointerCancel={cancelPointerMove}>
      {file === 0 && <span className="rank-coordinate">{8 - rank}</span>}{rank === 7 && <span className="file-coordinate">{'abcdefgh'[file]}</span>}
      {piece && <span className={`piece ${piece.color === 'w' ? 'white-piece' : 'black-piece'}`}>{PIECES[`${piece.color}${piece.type}`]}</span>}{isTarget && <span className={`move-target ${piece ? 'capture-target' : ''}`} />}
    </button>);
  }

  const whiteShare = Math.max(8, Math.min(92, 50 + (analysis?.evaluation_cp ?? 0) / 18));
  const persistedIds = new Set(savedGames.map((game) => game.id));
  const sessionGames = games.filter((game) => !game.recordId || !persistedIds.has(game.recordId)).map((game) => ({
    id: game.id, name: game.name, white: game.white, black: game.black, result: game.result, status: game.completed ? 'completed' : 'in_progress', move_count: game.moves.length, updated_at: '', localGame: game,
  }));
  const historyItems = [...savedGames, ...sessionGames];
  const filteredHistory = historyItems.filter((game) => `${game.name} ${game.white} ${game.black} ${game.result}`.toLowerCase().includes(historySearch.toLowerCase()));
  const selectedMove = cursor > 0 ? moves[cursor - 1] : null;
  const selectedAnnotation = selectedMove ? activeGame?.annotations?.[cursor] : null;
  const selectedBeforeAnalysis = selectedMove ? activeGame?.positionAnalyses?.[cursor - 1] : null;
  const selectedAfterAnalysis = selectedMove ? activeGame?.positionAnalyses?.[cursor] : null;
  React.useEffect(() => { setCoachResult(''); setCoachError(''); setCoachState('idle'); }, [activeId, cursor]);
  const reviewAnnotations = activeGame?.annotations || {};
  const reviewCounts = Object.values(reviewAnnotations).reduce((counts, item) => ({ ...counts, [item.type]: (counts[item.type] || 0) + 1 }), {});
  const biggestMistake = Object.entries(reviewAnnotations).filter(([, item]) => ['inaccuracy', 'mistake', 'blunder'].includes(item.type)).sort((a, b) => b[1].loss - a[1].loss)[0];
  const bestReviewedMove = Object.entries(reviewAnnotations).find(([, item]) => item.type === 'good' || item.type === 'brilliant');
  const analysisExplanation = selectedMove && selectedBeforeAnalysis && selectedAfterAnalysis
    ? `${selectedAnnotation ? `${selectedAnnotation.type[0].toUpperCase()}${selectedAnnotation.type.slice(1)}: ` : ''}Stockfish's best move before this move was ${selectedBeforeAnalysis.best_move || 'unavailable'}. You played ${selectedMove.san}; the White-perspective evaluation changed from ${scoreLabel(selectedBeforeAnalysis)} to ${scoreLabel(selectedAfterAnalysis)} at the recorded search depth.`
    : selectedMove ? 'Engine data for both sides of this move is unavailable or below the classification depth; no explanation is assigned.'
      : analysis ? `Stockfish's best move is ${analysis.best_move} at depth ${analysis.depth}. The principal variation shows the candidate continuation; no strategic explanation is inferred.` : '';
  const notationRows = [];
  for (let i = 0; i < moves.length; i += 2) notationRows.push({ number: Math.floor(i / 2) + 1, white: moves[i], black: moves[i + 1], whiteIndex: i + 1, blackIndex: i + 2 });
  const visibleNotationRows = notationRows.filter((row) => {
    if (reviewFilter === 'all') return true;
    return [row.whiteIndex, row.blackIndex].some((ply) => activeGame?.annotations?.[ply]?.type === reviewFilter);
  });

  if (!authReady) return <div className="auth-boot"><span className="brand-mark">♞</span><span>Checking local account…</span></div>;
  if (authGateOpen && !authUser) return <AuthPortal onAuthenticated={enterAuthenticatedApp} onGuest={() => { setAuthGateOpen(false); setAuthNotice('Guest mode is active. Existing chess features and local games remain available.'); }} />;

  return <div className="app-shell">
    <header className="topbar">
      <div className="brand-block"><div className="brand-mark">♞</div><div><div className="brand-name">ChessMate</div><div className="brand-caption">ANALYSIS STUDIO</div></div></div>
      <div className={`backend-pill ${backend.state}`}><span className="connection-dot" />{backend.label}</div>
      <nav className="view-nav" aria-label="Main navigation"><button className={view === 'analysis' ? 'active' : ''} type="button" onClick={() => setView('analysis')}>Play & Review</button><button className={view === 'dashboard' ? 'active' : ''} type="button" onClick={() => setView('dashboard')}>Dashboard</button><button className={view === 'training' ? 'active' : ''} type="button" onClick={() => setView('training')}>Training</button>{authUser && <button className={view === 'account' ? 'active' : ''} type="button" onClick={() => setView('account')}>Account</button>}</nav>
      {view === 'analysis' && <><button className="secondary-button top-action" type="button" onClick={() => setSaveDialog({ name: activeGame?.name || savedGameNameRef.current || 'ChessMate practice' })}>{saveState === 'saving' ? 'Saving…' : saveState === 'saved' ? 'Saved ✓' : 'Save Game'}</button><button className="secondary-button top-action" type="button" onClick={exportCurrentPgn}>Export PGN</button><button className="primary-button import-button" type="button" onClick={() => fileInput.current?.click()}><span>＋</span> Import PGN</button><input ref={fileInput} className="visually-hidden" type="file" accept=".pgn,.txt,text/plain" onChange={(event) => importPgn(event.target.files?.[0])} /></>}
      <div className="auth-top-actions">{authUser ? <><span title={authUser.email}>{authUser.full_name}</span><button className="auth-top-button" type="button" onClick={() => void logoutAccount()}>Sign out</button></> : <button className="auth-top-button" type="button" onClick={() => setAuthGateOpen(true)}>Sign in</button>}</div>
    </header>
    {authNotice && <div className="auth-app-notice" role="status">{authNotice}<button type="button" aria-label="Dismiss account message" onClick={() => setAuthNotice('')}>×</button></div>}
    {view === 'account' && authUser ? <AccountPanel user={authUser} onUserUpdated={setAuthUser} onLogout={logoutAccount} /> : view === 'dashboard' ? <main className="dashboard-layout">
      <div className="dashboard-heading"><div><div className="eyebrow">YOUR ANALYZED GAMES</div><h1>Player performance</h1><p>Only saved games with completed Stockfish review contribute to these summaries.</p></div><button className="secondary-button" type="button" onClick={() => void loadDashboard()}>Refresh</button></div>
      <section className="panel dashboard-filters"><label>Play as<select value={dashboardFilters.side} onChange={(event) => setDashboardFilters((value) => ({ ...value, side: event.target.value }))}><option value="white">White</option><option value="black">Black</option></select></label><label>Result<select value={dashboardFilters.outcome} onChange={(event) => setDashboardFilters((value) => ({ ...value, outcome: event.target.value }))}><option value="all">All results</option><option value="wins">Wins</option><option value="losses">Losses</option><option value="draws">Draws</option></select></label><label>From<input type="date" value={dashboardFilters.date_from} onChange={(event) => setDashboardFilters((value) => ({ ...value, date_from: event.target.value }))} /></label><label>To<input type="date" value={dashboardFilters.date_to} onChange={(event) => setDashboardFilters((value) => ({ ...value, date_to: event.target.value }))} /></label><span>Results are from the selected side’s perspective.</span></section>
      {dashboardState === 'loading' && <div className="panel page-state"><span className="spinner" /> Loading saved-game statistics…</div>}
      {dashboardState === 'error' && <div className="panel page-state error-message">Dashboard could not be loaded. Check the local backend and retry.</div>}
      {dashboardState === 'ready' && dashboardData && <><section className="dashboard-cards"><article className="panel metric-card"><span>Games analyzed</span><strong>{dashboardData.total_games_analyzed}</strong></article><article className="panel metric-card"><span>Wins · losses · draws</span><strong>{dashboardData.wins} · {dashboardData.losses} · {dashboardData.draws}</strong></article><article className="panel metric-card"><span>Average accuracy</span><strong>{dashboardData.average_accuracy == null ? 'Not calculated' : `${dashboardData.average_accuracy}%`}</strong><small>Accuracy is omitted until a reliable metric is implemented.</small></article></section><section className="dashboard-columns"><article className="panel dashboard-card"><div className="panel-heading"><h2>Move classifications</h2></div><div className="report-counts">{Object.entries(dashboardData.classification_counts).map(([type, count]) => <div key={type}><strong>{count}</strong><span>{type}</span></div>)}</div></article><article className="panel dashboard-card"><div className="panel-heading"><h2>Recurring weaknesses</h2></div>{dashboardData.common_weaknesses.length ? dashboardData.common_weaknesses.map((weakness) => <div className="weakness-item" key={weakness.weakness_code}><strong>{weakness.title}</strong><span>{weakness.example_count} supporting mistakes</span><p>{weakness.reason}</p></div>) : <p className="empty-copy">No recurring weakness has enough analyzed examples yet.</p>}</article></section><section className="dashboard-columns"><article className="panel dashboard-card"><div className="panel-heading"><h2>Recent performance</h2></div>{dashboardData.recent_performance.length ? dashboardData.recent_performance.map((item) => <div className="dashboard-game-row" key={item.id}><span><strong>{item.name}</strong><small>{item.date || 'Date unknown'} · {item.result}</small></span><b>{item.outcome === 'unknown' ? 'Unknown result' : item.outcome}</b><span>{item.counts.blunder} blunders · {item.counts.mistake} mistakes</span></div>) : <p className="empty-copy">Analyze and save a completed game to populate your dashboard.</p>}</article><article className="panel dashboard-card"><div className="panel-heading"><h2>Improvement over time</h2></div>{dashboardData.improvement_by_month.length ? dashboardData.improvement_by_month.map((item) => <div className="dashboard-game-row" key={item.month}><strong>{item.month}</strong><span>{item.games} games</span><span>{item.blunders} blunders · {item.mistakes} mistakes · {item.inaccuracies} inaccuracies</span></div>) : <p className="empty-copy">A trend will appear after analyzed games have dates.</p>}</article></section></>}
    </main> : view === 'training' ? <main className="training-layout"><div className="dashboard-heading"><div><div className="eyebrow">PERSONALIZED PRACTICE</div><h1>Training from your games</h1><p>Exercises come only from completed saved games with Stockfish analysis.</p></div><button className="secondary-button" type="button" disabled={trainingState === 'loading'} onClick={() => void refreshRecommendations()}>{trainingState === 'loading' ? 'Updating…' : 'Refresh recommendations'}</button></div>{trainingState === 'loading' && <div className="panel page-state"><span className="spinner" /> Loading saved-game training data…</div>}{trainingState === 'error' && <div className="panel page-state error-message">Training data could not be loaded. Check the local backend and retry.</div>}{trainingState === 'ready' && <><section className="training-section"><div className="panel-heading"><div><div className="eyebrow">RECOMMENDATIONS</div><h2>Practice priorities</h2></div></div>{trainingData.recommendations.length ? <div className="recommendation-grid">{trainingData.recommendations.map((recommendation) => <article className="panel recommendation-card" key={recommendation.id}><div className="panel-heading"><h3>{recommendation.title}</h3><span>{recommendation.example_count} examples</span></div><p>{recommendation.reason}</p><p><strong>Exercise:</strong> {recommendation.exercise}</p><div className="recommendation-footer"><span>{recommendation.difficulty}</span><select aria-label={`Progress for ${recommendation.title}`} value={recommendation.status} onChange={(event) => void setRecommendationStatus(recommendation, event.target.value)}><option value="new">New</option><option value="in_progress">In progress</option><option value="completed">Completed</option></select></div></article>)}</div> : <p className="empty-copy">No recurring recommendation yet. Complete analysis for more saved games, then refresh.</p>}</section><section className="training-section"><div className="panel-heading"><div><div className="eyebrow">FROM COMPLETED GAME REVIEW</div><h2>Practice a better move</h2></div><span>{trainingData.mistakes.length} positions</span></div>{trainingData.mistakes.length ? <div className="mistake-training-list">{trainingData.mistakes.map((mistake) => { const progress = trainingData.progress[`${mistake.source_game_id}:${mistake.ply}`]; return <article className="panel mistake-training-row" key={mistake.id}><div><strong>{mistake.game} · {mistake.move_number}{mistake.side === 'white' ? '.' : '…'} {mistake.played}</strong><span>{mistake.classification} · lost about {mistake.loss_cp} centipawns · best {mistake.best_move}</span><small>{progress ? `${progress.attempts} attempts · ${progress.successes || 0} exact best moves` : 'Not practiced yet'}</small></div><button className="primary-button" type="button" onClick={() => practiceSavedMistake(mistake)}>Practice position</button></article>; })}</div> : <p className="empty-copy">No classified mistakes are available. Review a completed saved game first.</p>}</section></>}</main> : <main className="workspace">
      <aside className="panel library-panel">
        <div className="panel-heading"><div><div className="eyebrow">LOCAL DATABASE</div><h2>Game history</h2></div><span className="count-badge">{historyItems.length}</span></div>
        <input className="history-search" aria-label="Search game history" placeholder="Search games or players" value={historySearch} onChange={(event) => setHistorySearch(event.target.value)} />
        {filteredHistory.length === 0 ? <div className="empty-library"><div className="empty-icon">▤</div><p>{historyItems.length ? 'No games match this search.' : 'No saved games yet.'}</p><button className="text-button" type="button" onClick={loadSample}>Load sample game</button></div> : <div className="game-list">{filteredHistory.map((game) => {
          const selected = savedGameId === game.id || activeId === game.localGame?.id;
          const open = () => game.localGame ? openGame(game.localGame) : void openSavedGame(game);
          return <article key={game.id} className={`game-history-card ${selected ? 'active' : ''}`}>
            <button type="button" className="game-card" onClick={open}>
              <span className="game-card-top"><span className="game-event">{game.name}</span><span className={`result-chip ${game.status === 'completed' ? 'finished' : ''}`}>{game.status === 'completed' ? game.result : 'In progress'}</span></span>
              <span className="game-players">{game.white}<span> vs </span>{game.black}</span>
              <span className="game-card-bottom"><span>{game.updated_at ? new Date(game.updated_at).toLocaleString() : 'Current session'}</span><span>{Math.ceil(game.move_count / 2)} moves</span></span>
            </button>
            {!game.localGame && <div className="history-actions"><button type="button" onClick={() => void renameSavedGame(game)}>Rename</button><button type="button" onClick={() => void exportSavedPgn(game)}>Export PGN</button><button type="button" onClick={() => void deleteSavedGame(game)}>Delete</button></div>}
          </article>;
        })}</div>}
        <div className="library-footer"><span className="footer-chess">♟</span><div><strong>Local game history</strong><small>Saved in the ChessMate SQLite database.</small></div></div>
      </aside>

      <section className="board-column">
        <div className="panel board-panel">
          <div className="board-heading"><div><div className="eyebrow">{activeGame ? 'GAME REVIEW' : 'POSITION STUDY'}</div><h1>{activeGame?.name || 'Untitled position'}</h1></div><span className={`status-tag ${completed ? 'complete' : ''}`}>{practiceResult || (completed ? 'COMPLETED' : 'ANALYSIS BOARD')}</span></div>
          <div className="player-strip"><div className="avatar black-avatar">♟</div><div><strong>{activeGame?.black || 'Black'}</strong><small>{activeGame?.date || 'Black pieces'}</small></div><span className="player-result">{activeGame?.result || '—'}</span></div>
          <div className="board-frame"><div className={`chessboard ${boardFlipped ? 'board-flipped' : ''}`}>{squareButtons}
            {arrowUci && <svg className="best-move-arrow" viewBox="0 0 8 8" aria-hidden="true"><defs><marker id="best-arrow-head" markerWidth="0.45" markerHeight="0.45" refX="0.34" refY="0.22" orient="auto" markerUnits="strokeWidth"><path d="M0,0 L0.44,0.22 L0,0.44 z" fill="#ffe28a" /></marker></defs><line x1={arrowFromFile + 0.5} y1={arrowFromRank + 0.5} x2={arrowToFile + 0.5} y2={arrowToRank + 0.5} markerEnd="url(#best-arrow-head)" /></svg>}
          </div></div>
          <div className="player-strip bottom-player"><div className="avatar white-avatar">♙</div><div><strong>{activeGame?.white || 'White'}</strong><small>{board.turn() === 'w' ? 'White to move' : 'Black to move'}</small></div><span className="player-result">{activeGame?.result || '—'}</span></div>
          <div className="board-controls"><div className="control-group">
            <button type="button" className="control-button" title="First move" aria-label="First move" onClick={() => navigate(0)} disabled={!moves.length || cursor === 0}>|◀</button>
            <button type="button" className="control-button" title="Previous move" aria-label="Previous move" onClick={() => navigate(cursor - 1)} disabled={!moves.length || cursor === 0}>‹</button>
            <span className="move-counter">{cursor} <span>/</span> {moves.length}</span>
            <button type="button" className="control-button" title="Next move" aria-label="Next move" onClick={() => navigate(cursor + 1)} disabled={cursor >= moves.length}>›</button>
            <button type="button" className="control-button" title="Last move" aria-label="Last move" onClick={() => navigate(moves.length)} disabled={!moves.length || cursor >= moves.length}>▶|</button>
          </div><span className="turn-label"><span className={`turn-dot ${board.turn() === 'b' ? 'black-turn' : ''}`} />{board.isCheck() ? 'Check' : board.isGameOver() ? 'Game over' : `${board.turn() === 'w' ? 'White' : 'Black'} to move`}</span></div>
          {practiceMode && <div className="practice-game-controls"><button type="button" className="secondary-button" onClick={startNewPractice}>New game</button><button type="button" className="secondary-button" disabled={!cursor} onClick={undoPracticeMove}>Undo</button><button type="button" className="secondary-button" onClick={() => setBoardFlipped((value) => !value)}>Flip board</button><label><input type="checkbox" checked={engineOpponent} onChange={(event) => setEngineOpponent(event.target.checked)} /> Play engine</label>{engineOpponent && <><label>Play as <select value={humanColor} onChange={(event) => setHumanColor(event.target.value)}><option value="w">White</option><option value="b">Black</option></select></label><label>Difficulty <select value={engineDifficulty} onChange={(event) => setEngineDifficulty(Number(event.target.value))}><option value="4">Easy</option><option value="8">Normal</option><option value="12">Strong</option><option value="16">Very strong</option></select></label>{engineThinking && <span className="engine-turn-status"><span className="spinner" /> Engine thinking…</span>}<button type="button" className="secondary-button" disabled={completed} onClick={resignPractice}>Resign</button></>}</div>}
          {trainingExercise && <div className="training-position-card"><div><strong>Practice from {trainingExercise.game} · move {trainingExercise.move_number}</strong><div>{trainingFeedback || `Find a stronger move than ${trainingExercise.played}. Side to move: ${board.turn() === 'w' ? 'White' : 'Black'}.`}</div></div><button className="secondary-button" type="button" onClick={retryTrainingExercise}>Retry position</button></div>}
        </div>
        {notice && <div className="notice" role="status">{notice}<button type="button" aria-label="Dismiss notice" onClick={() => setNotice('')}>×</button></div>}
      </section>

      <aside className="right-column">
        <section className="panel analysis-panel">
          <div className="panel-heading analysis-heading"><div><div className="eyebrow">STOCKFISH 19</div><h2>Position analysis</h2></div><span className="engine-spark">✦</span></div>
          <label className="arrow-toggle"><input type="checkbox" checked={showBestMoveArrow} onChange={(event) => setShowBestMoveArrow(event.target.checked)} /> Show best-move arrow</label>
          {practiceMode ? <div className="practice-analysis-controls">
            <label className="practice-toggle"><input type="checkbox" checked={liveAnalysisEnabled} onChange={(event) => { invalidatePracticeAnalysis(); setLiveAnalysisEnabled(event.target.checked); }} /><span>Live practice analysis</span></label>
            <label className="depth-control">Analysis depth <select value={analysisDepth} onChange={(event) => { const depth = Number(event.target.value); invalidatePracticeAnalysis(); setAnalysisDepth(depth); void updateCoachSettings({ analysis_depth: depth }); }}>{[1, 4, 8, 12, 16, 20, 24, 30].map((depth) => <option key={depth} value={depth}>{depth}</option>)}</select></label>
            <p>Live suggestions apply only to ChessMate’s standalone practice board. Completed PGNs use full-game review.</p>
          </div> : <>
            {!completed && <div className="analysis-locked"><span className="lock-icon">▣</span><span>Engine review is available for completed PGN games only.</span></div>}
            <button className="primary-button analyze-button" type="button" disabled={!completed || analysisState === 'loading' || analysisState === 'reviewing' || backend.state === 'offline'} onClick={analyzeCurrent}>{analysisState === 'loading' ? <><span className="spinner" />Analyzing position…</> : 'Analyze current position'}</button>
            {reviewMode && analysisState !== 'error' ? <button className="secondary-button review-button" type="button" onClick={exitReview}>{analysisState === 'reviewing' && reviewProgress ? `Reviewing · ${reviewProgress.done}/${reviewProgress.total} · Exit` : 'Exit full-game review'}</button> : <button className="secondary-button review-button" type="button" disabled={!completed || !moves.length || analysisState === 'reviewing' || backend.state === 'offline'} onClick={reviewMode ? reviewGame : () => { setReviewMode(true); void reviewGame(); }}>{reviewMode ? 'Retry full-game review' : 'Review full game'}</button>}
          </>}
          {practiceMode && analysisState === 'loading' && <div className="practice-loading" role="status"><span className="spinner" />Analyzing practice position…</div>}
          {analysisError && <div className="error-message" role="alert">{analysisError}</div>}
          {analysis && <><div className="eval-block"><div className="eval-label-row"><span>WHITE</span><strong>{analysis.evaluation}</strong><span>BLACK</span></div><div className="eval-bar"><span style={{ width: `${whiteShare}%` }} /></div><div className="eval-foot"><span>{analysis.evaluation_pov} perspective</span><span>Depth {analysis.depth}</span></div></div>
            {analysis.best_move && <div className="analysis-stat"><span className="stat-icon green">➜</span><div><small>BEST MOVE</small><strong>{analysis.best_move} <em>{analysis.best_move_uci}</em></strong></div></div>}
            {analysis.principal_variation && <div className="pv-block"><div className="stat-title">PRINCIPAL VARIATION</div><p>{analysis.principal_variation.join(' ') || 'No variation returned'}</p></div>}
            {analysis.candidates?.length > 1 && <div className="candidate-list"><div className="stat-title">TOP CANDIDATE MOVES · WHITE POV</div>{analysis.candidates.slice(0, 3).map((candidate, index) => <div className={`candidate-row ${index === 0 ? 'best' : ''}`} key={`${candidate.best_move_uci}-${index}`}><div><strong>{index + 1}. {candidate.best_move}</strong><span>{scoreLabel(candidate)} · depth {candidate.depth}</span></div><small>{candidate.principal_variation.join(' ')}</small></div>)}</div>}
            <div className="explanation-block"><div className="stat-title">MOVE EXPLANATION</div>{selectedMove ? <><div className="played-move-row"><strong>Played: {selectedMove.san}</strong><span>{selectedAnnotation ? `${CLASSIFICATION_SYMBOLS[selectedAnnotation.type]} ${selectedAnnotation.type}` : 'No clear error detected'}</span></div><div className="before-after-row"><span>Before <b>{scoreLabel(selectedBeforeAnalysis)}</b></span><span>After <b>{scoreLabel(selectedAfterAnalysis)}</b></span></div><p>{analysisExplanation}</p>{(!selectedBeforeAnalysis || !selectedAfterAnalysis) && <p className="empty-copy">Stockfish data for both positions is required before the local coach can explain this move.</p>}<label className="depth-control">Coach level <select value={coachSettings.explanation_level || 'beginner'} onChange={(event) => void updateCoachSettings({ explanation_level: event.target.value })}><option value="beginner">Beginner</option><option value="intermediate">Intermediate</option><option value="advanced">Advanced</option></select></label><button className="secondary-button review-button" type="button" disabled={!selectedBeforeAnalysis || !selectedAfterAnalysis || coachState === 'loading'} onClick={() => void explainSelectedMove()}>{coachState === 'loading' ? <><span className="spinner" />Asking local coach…</> : coachState === 'error' ? 'Retry explanation' : 'Explain this move'}</button>{coachError && <p className="error-message" role="alert">{coachError}</p>}{coachResult && <p className="coach-result">{coachResult}</p>}{selectedAnnotation && ['inaccuracy', 'mistake', 'blunder'].includes(selectedAnnotation.type) && <button className="primary-button review-button" type="button" disabled={!selectedBeforeAnalysis?.best_move_uci} onClick={() => void practiceSelectedMistake()}>Practice this mistake</button>}</> : <p>{analysisExplanation || 'Select a move in a reviewed game to compare its evaluation before and after. Candidate lines are engine output; ChessMate does not invent strategic explanations.'}</p>}</div>
          </>}
          {analysisState === 'idle' && completed && <div className="analysis-placeholder"><span>✧</span><p>Analyze a position or review the full game to see engine insights.</p></div>}
        </section>
        {activeGame?.positionAnalyses && <section className="panel report-panel"><div className="panel-heading"><div><div className="eyebrow">ENGINE-DERIVED</div><h2>Game report</h2></div></div><div className="report-counts">{['brilliant', 'good', 'interesting', 'inaccuracy', 'mistake', 'blunder'].map((type) => <div key={type}><strong>{reviewCounts[type] || 0}</strong><span>{type}</span></div>)}</div><p>Counts include only moves with sufficient engine depth for classification. Accuracy and opening performance are omitted because this review does not calculate those metrics.</p>{bestReviewedMove && <p><strong>Engine-backed strong move:</strong> {Math.ceil(Number(bestReviewedMove[0]) / 2)}{Number(bestReviewedMove[0]) % 2 ? '.' : '…'} {moves[Number(bestReviewedMove[0]) - 1]?.san} ({bestReviewedMove[1].type})</p>}{biggestMistake && <p><strong>Largest evaluated loss:</strong> {Math.ceil(Number(biggestMistake[0]) / 2)}{Number(biggestMistake[0]) % 2 ? '.' : '…'} {moves[Number(biggestMistake[0]) - 1]?.san}, about {biggestMistake[1].loss} centipawns.</p>}</section>}
        <section className="panel settings-panel"><div className="panel-heading"><div><div className="eyebrow">OPTIONAL · LOCAL ONLY</div><h2>AI coach settings</h2></div></div><label className="depth-control">Ollama endpoint<input value={coachSettings.ollama_url || ''} onChange={(event) => setCoachSettings((current) => ({ ...current, ollama_url: event.target.value }))} onBlur={() => void updateCoachSettings({ ollama_url: coachSettings.ollama_url })} /></label><label className="depth-control">Installed model name<input placeholder="Choose a model installed in Ollama" value={coachSettings.ollama_model || ''} onChange={(event) => setCoachSettings((current) => ({ ...current, ollama_model: event.target.value }))} onBlur={() => void updateCoachSettings({ ollama_model: coachSettings.ollama_model })} /></label><p>Stockfish review works without Ollama. Coach explanations use your local model and are cached on this device.</p></section>
        <section className="panel moves-panel">
          <div className="panel-heading moves-heading"><div><div className="eyebrow">GAME SCORE</div><h2>Move list</h2></div><div className="review-navigation"><select aria-label="Filter reviewed moves" value={reviewFilter} onChange={(event) => setReviewFilter(event.target.value)}><option value="all">All moves</option><option value="blunder">Blunders</option><option value="mistake">Mistakes</option><option value="inaccuracy">Inaccuracies</option></select><button type="button" disabled={!activeGame?.annotations} onClick={() => jumpToReviewError(-1)}>Prev error</button><button type="button" disabled={!activeGame?.annotations} onClick={() => jumpToReviewError(1)}>Next error</button></div></div>
          {moves.length === 0 ? <div className="moves-empty">Import a PGN to see the moves.</div> : visibleNotationRows.length === 0 ? <div className="moves-empty">No moves match this classification filter.</div> : <div className="notation-list">{visibleNotationRows.map((row) => <div className="notation-row" key={row.number}>
            <span className="move-number">{row.number}.</span>
            <button className={`notation-move ${cursor === row.whiteIndex ? 'current' : ''}`} type="button" onClick={() => navigate(row.whiteIndex)}>{row.white.san}{activeGame?.annotations?.[row.whiteIndex] && <span className={`move-mark ${activeGame.annotations[row.whiteIndex].type}`}>{activeGame.annotations[row.whiteIndex].symbol}</span>}</button>
            {row.black && <button className={`notation-move ${cursor === row.blackIndex ? 'current' : ''}`} type="button" onClick={() => navigate(row.blackIndex)}>{row.black.san}{activeGame?.annotations?.[row.blackIndex] && <span className={`move-mark ${activeGame.annotations[row.blackIndex].type}`}>{activeGame.annotations[row.blackIndex].symbol}</span>}</button>}
          </div>)}</div>}
          {activeGame?.annotations && Object.keys(activeGame.annotations).length > 0 && <div className="annotation-legend">{['brilliant', 'good', 'interesting', 'inaccuracy', 'mistake', 'blunder'].map((type) => <span key={type}><i className={type} />{CLASSIFICATION_SYMBOLS[type]} {type}</span>)}</div>}
        </section>
      </aside>
    </main>}
    {dragPointer && <div className={`drag-ghost ${dragPointer.color === 'w' ? 'white-piece' : 'black-piece'}`} style={{ left: dragPointer.x, top: dragPointer.y }} aria-hidden="true">{dragPointer.glyph}</div>}
    {saveDialog && <div className="modal-backdrop" role="presentation" onClick={() => setSaveDialog(null)}><form className="save-dialog" role="dialog" aria-modal="true" aria-labelledby="save-title" onClick={(event) => event.stopPropagation()} onSubmit={(event) => { event.preventDefault(); void saveCurrentGame(saveDialog.name).catch(() => undefined); }}><div className="eyebrow">LOCAL GAME HISTORY</div><h2 id="save-title">Save game</h2><label>Game name<input autoFocus maxLength={120} value={saveDialog.name} onChange={(event) => setSaveDialog((current) => ({ ...current, name: event.target.value }))} /></label><div className="save-dialog-actions"><button type="button" className="secondary-button" onClick={() => setSaveDialog(null)}>Cancel</button><button type="submit" className="primary-button" disabled={!saveDialog.name.trim() || saveState === 'saving'}>{saveState === 'saving' ? 'Saving…' : 'Save Game'}</button></div></form></div>}
    {promotion && <div className="modal-backdrop" role="presentation" onClick={() => setPromotion(null)}><div className="promotion-dialog" role="dialog" aria-modal="true" aria-label="Choose promotion piece" onClick={(event) => event.stopPropagation()}><div className="eyebrow">PROMOTE PAWN</div><h2>Choose a piece</h2><div className="promotion-options">{['q', 'r', 'b', 'n'].map((type) => <button key={type} type="button" onClick={() => commitMove(promotion.from, promotion.to, type)}>{PIECES[`${board.turn()}${type}`]}</button>)}</div></div></div>}
  </div>;
}
