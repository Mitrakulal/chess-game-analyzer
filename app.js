"use strict";
/* Chess Game Analyzer — unlimited Chess.com-style game review.
   Everything runs client-side: games come from Chess.com's public API
   (plain GETs, no login), analysis runs in a Stockfish Web Worker. */

const $ = (id) => document.getElementById(id);
const PIECE_BASE = "https://cdn.jsdelivr.net/gh/lichess-org/lila@master/public/piece/cburnett/";
const SF16_BASE = "https://cdn.jsdelivr.net/npm/stockfish@16.0.0/src/";
const SF10_URL = "https://cdn.jsdelivr.net/npm/stockfish.js@10.0.2/stockfish.js";
const API_BASE = "https://api.chess.com/pub";
const LS_USERNAME = "cga_username";
const LS_SAVED = "cga_saved_v1";
const PIECE_VALUES = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
const START_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";

const CLASSIFICATIONS = {
  brilliant: { label: "Brilliant", icon: "!!", color: "#1baca6" },
  great:     { label: "Great",     icon: "!",  color: "#5c8bb0" },
  best:      { label: "Best",      icon: "★",  color: "#81b64c" },
  excellent: { label: "Excellent", icon: "✓",  color: "#81b64c" },
  good:      { label: "Good",      icon: "✓",  color: "#95b776" },
  book:      { label: "Book",      icon: "📖", color: "#a88865" },
  inaccuracy:{ label: "Inaccuracy",icon: "?!", color: "#f0c15c" },
  mistake:   { label: "Mistake",   icon: "?",  color: "#e58f2a" },
  miss:      { label: "Miss",      icon: "✕",  color: "#e0655a" },
  blunder:   { label: "Blunder",   icon: "??", color: "#ca3431" },
};
const CLS_ORDER = ["brilliant","great","best","excellent","good","book","inaccuracy","mistake","miss","blunder"];
const DEPTHS = {
  fast:   { depth: 14, movetime: 350 },
  normal: { depth: 16, movetime: 650 },
  deep:   { depth: 19, movetime: 1500 },
};

/* ---------------- State ---------------- */
const state = {
  game: null,          // parsed game
  analysis: null,      // { positions: [...], moves: [...], accuracy: {w,b} }
  ply: 0,              // 0 = start, k = after k moves
  orientation: "w",
  username: "",
  showArrow: true,
  autoplay: null,
  analyzing: false,
  analysisGen: 0,
  engineName: null,
};

/* ---------------- Small helpers ---------------- */
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
function pieceImg(color, type) { return PIECE_BASE + color + type.toUpperCase() + ".svg"; }

/* Win % for White from a white-perspective centipawn score (Lichess model). */
function winPctWhite(cp) {
  const c = clamp(cp, -1500, 1500);
  return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * c)) - 1);
}
/* Effective cp (white perspective) from an engine score object {cp, mate}. */
function effectiveCp(score) {
  if (!score) return 0;
  if (score.mate !== null && score.mate !== undefined) {
    return score.mate > 0 ? 1500 - Math.min(score.mate, 20) * 10
                          : -1500 + Math.min(-score.mate, 20) * 10;
  }
  return clamp(score.cp ?? 0, -1500, 1500);
}
function formatEval(score) {
  if (!score) return "0.0";
  if (score.mate !== null && score.mate !== undefined) {
    if (Math.abs(score.mate) >= 999) return score.mate > 0 ? "M0" : "-M0";
    return (score.mate > 0 ? "M" : "-M") + Math.abs(score.mate);
  }
  const v = (score.cp ?? 0) / 100;
  return (v > 0 ? "+" : "") + v.toFixed(1);
}
function moveAccuracy(winLoss) {
  return clamp(103.1668 * Math.exp(-0.04354 * Math.max(0, winLoss)) - 3.1669, 0, 100);
}

/* Plain GET JSON with one retry. No custom headers (avoids CORS preflight). */
async function fetchJson(url) {
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, { method: "GET" });
      if (res.status === 404) throw new Error("not-found");
      if (!res.ok) throw new Error("http-" + res.status);
      return await res.json();
    } catch (err) {
      lastErr = err;
      if (err.message === "not-found") throw err;
      if (attempt === 0) await new Promise((r) => setTimeout(r, 700));
    }
  }
  throw lastErr;
}

/* ---------------- PGN parsing ---------------- */
function parseHeaders(pgn) {
  const headers = {};
  const re = /\[(\w+)\s+"([^"]*)"\]/g;
  let m;
  while ((m = re.exec(pgn)) !== null) headers[m[1]] = m[2];
  return headers;
}

function parsePgn(pgn) {
  if (typeof Chess === "undefined") throw new Error("Chess library failed to load — check your connection and reload.");
  const headers = parseHeaders(pgn);
  let body = pgn
    .replace(/\[[^\]]*\]/g, " ")          // headers
    .replace(/\{[^}]*\}/g, " ")           // comments incl. [%clk ...]
    .replace(/;[^\n]*/g, " ")             // ; comments
    .replace(/\$\d+/g, " ");              // NAGs
  // strip variations (nested parentheses)
  let depth = 0, cleaned = "";
  for (const ch of body) {
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (depth === 0) cleaned += ch;
  }
  const tokens = cleaned.split(/\s+/).filter(Boolean)
    .filter((t) => !/^\d+\.(\.\.)?$/.test(t) && !/^\d+\.\.\.$/.test(t))
    .map((t) => t.replace(/^\d+\.+/, ""))
    .filter((t) => t && !["1-0", "0-1", "1/2-1/2", "*", "½-½"].includes(t));

  const chess = new Chess();
  if (headers.FEN) chess.load(headers.FEN);
  const moves = [];
  const fens = [chess.fen()];
  for (const san of tokens) {
    const legalCount = chess.moves().length;
    const mv = chess.move(san, { sloppy: true });
    if (!mv) break; // stop at first unparseable token; keep what we have
    moves.push({
      san: mv.san, from: mv.from, to: mv.to, color: mv.color,
      piece: mv.piece, captured: mv.captured || null,
      promotion: mv.promotion || null, flags: mv.flags,
      fenBefore: fens[fens.length - 1], fenAfter: chess.fen(),
      legalCount,
    });
    fens.push(chess.fen());
  }
  if (moves.length === 0) throw new Error("Couldn't read any moves from that PGN. Check the text and try again.");
  return {
    pgn, headers, moves, fens,
    white: headers.White || "White",
    black: headers.Black || "Black",
    whiteElo: headers.WhiteElo || "",
    blackElo: headers.BlackElo || "",
    result: headers.Result || "*",
    eco: headers.ECO || "",
    opening: openingName(headers),
    date: (headers.Date || "").replace(/\./g, "-"),
    timeControl: headers.TimeControl || "",
    termination: headers.Termination || "",
  };
}

function openingName(headers) {
  if (headers.Opening) return headers.Opening;
  const url = headers.ECOUrl || "";
  const slug = url.split("/openings/")[1];
  if (!slug) return "";
  return decodeURIComponent(slug).replace(/-/g, " ").replace(/\s+\d+\..*$/, "").trim();
}

function sanOfUci(fen, uci) {
  if (!uci || uci.length < 4) return null;
  const chess = new Chess(fen);
  const mv = chess.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] || "q" });
  return mv ? mv.san : null;
}
function uciOfMove(mv) { return mv.from + mv.to + (mv.promotion || ""); }

function materialBalance(fen) {
  // white minus black, in pawns
  const board = fen.split(" ")[0];
  let bal = 0;
  for (const ch of board) {
    const v = PIECE_VALUES[ch.toLowerCase()];
    if (v) bal += ch === ch.toUpperCase() ? v : -v;
  }
  return bal;
}
function capturedBy(fen) {
  // pieces each side has captured, derived from what's missing
  const start = { p: 8, n: 2, b: 2, r: 2, q: 1 };
  const present = { w: { p:0,n:0,b:0,r:0,q:0 }, b: { p:0,n:0,b:0,r:0,q:0 } };
  for (const ch of fen.split(" ")[0]) {
    const t = ch.toLowerCase();
    if (present.w[t] !== undefined) present[ch === ch.toUpperCase() ? "w" : "b"][t]++;
  }
  const missing = (side) => {
    const out = [];
    for (const t of ["q","r","b","n","p"]) {
      const n = Math.max(0, start[t] - present[side][t]);
      for (let i = 0; i < n; i++) out.push(t);
    }
    return out;
  };
  return { byWhite: missing("b"), byBlack: missing("w") };
}

/* ---------------- Board rendering ---------------- */
const FILES = "abcdefgh";
function squareXY(sq, orientation) {
  const f = FILES.indexOf(sq[0]), r = parseInt(sq[1], 10) - 1;
  const x = orientation === "w" ? f : 7 - f;
  const y = orientation === "w" ? 7 - r : r;
  return { x, y };
}
function boardPieces(fen) {
  const out = {};
  const rows = fen.split(" ")[0].split("/");
  rows.forEach((row, ri) => {
    let f = 0;
    for (const ch of row) {
      if (/\d/.test(ch)) f += parseInt(ch, 10);
      else { out[FILES[f] + (8 - ri)] = { color: ch === ch.toUpperCase() ? "w" : "b", type: ch.toLowerCase() }; f++; }
    }
  });
  return out;
}

function renderBoard(animateFromTo) {
  const game = state.game;
  const fen = game ? game.fens[state.ply] : START_FEN;
  const pieces = boardPieces(fen);
  const lastMove = game && state.ply > 0 ? game.moves[state.ply - 1] : null;
  const board = $("board");
  board.innerHTML = "";
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      const f = state.orientation === "w" ? x : 7 - x;
      const r = state.orientation === "w" ? 7 - y : y;
      const sq = FILES[f] + (r + 1);
      const div = document.createElement("div");
      div.className = "sq " + ((f + r) % 2 === 1 ? "light" : "dark");
      if (lastMove && (sq === lastMove.from || sq === lastMove.to)) div.classList.add("hl");
      if (x === 0) div.innerHTML += `<span class="coord rank">${r + 1}</span>`;
      if (y === 7) div.innerHTML += `<span class="coord file">${FILES[f]}</span>`;
      const p = pieces[sq];
      const hideForAnim = animateFromTo && sq === animateFromTo.to;
      if (p && !hideForAnim) {
        const img = document.createElement("img");
        img.className = "piece";
        img.src = pieceImg(p.color, p.type);
        img.alt = "";
        img.draggable = false;
        div.appendChild(img);
      }
      board.appendChild(div);
    }
  }
  renderArrowAndBadge();
  renderEvalBar();
  renderPlayerBars();
  if (animateFromTo) animatePiece(animateFromTo, pieces);
}

function animatePiece({ from, to }, piecesAfter) {
  const wrap = $("boardWrap");
  const p = piecesAfter[to];
  if (!p) return;
  const a = squareXY(from, state.orientation);
  const b = squareXY(to, state.orientation);
  const img = document.createElement("img");
  img.className = "piece-fly";
  img.src = pieceImg(p.color, p.type);
  img.alt = "";
  img.style.left = a.x * 12.5 + "%";
  img.style.top = a.y * 12.5 + "%";
  wrap.appendChild(img);
  requestAnimationFrame(() => {
    img.style.transform = `translate(${(b.x - a.x) * 100}%, ${(b.y - a.y) * 100}%)`;
  });
  setTimeout(() => { img.remove(); renderBoard(); }, 300);
}

function renderArrowAndBadge() {
  const svg = $("boardOverlay");
  const badgeLayer = $("badgeLayer");
  svg.innerHTML = "";
  badgeLayer.innerHTML = "";
  const game = state.game;
  if (!game) return;

  // Classification badge on the destination square of the last played move
  const cls = state.analysis?.moves?.[state.ply - 1]?.classification;
  if (state.ply > 0 && cls && CLASSIFICATIONS[cls]) {
    const mv = game.moves[state.ply - 1];
    const { x, y } = squareXY(mv.to, state.orientation);
    const badge = document.createElement("div");
    badge.className = "move-badge";
    badge.style.background = CLASSIFICATIONS[cls].color;
    badge.style.left = x * 12.5 + "%";
    badge.style.top = y * 12.5 + "%";
    badge.style.width = "12.5%";
    badge.style.height = "12.5%";
    badge.textContent = CLASSIFICATIONS[cls].icon;
    badge.title = CLASSIFICATIONS[cls].label;
    badgeLayer.appendChild(badge);
  }

  // Best-move arrow: the better alternative to a bad move just played,
  // otherwise the engine's choice for the side to move.
  if (!state.showArrow || !state.analysis) return;
  let arrowUci = null;
  const lastCls = state.analysis.moves?.[state.ply - 1]?.classification;
  if (state.ply > 0 && ["inaccuracy", "mistake", "miss", "blunder"].includes(lastCls)) {
    arrowUci = state.analysis.positions[state.ply - 1]?.bestUci;
    if (arrowUci === uciOfMove(game.moves[state.ply - 1])) arrowUci = null;
  }
  if (!arrowUci) {
    const pos = state.analysis.positions[state.ply];
    const next = game.moves[state.ply];
    if (pos?.bestUci && next && uciOfMove(next) !== pos.bestUci) arrowUci = pos.bestUci;
  }
  if (!arrowUci) return;
  const from = squareXY(arrowUci.slice(0, 2), state.orientation);
  const to = squareXY(arrowUci.slice(2, 4), state.orientation);
  const x1 = from.x * 100 + 50, y1 = from.y * 100 + 50;
  const x2 = to.x * 100 + 50, y2 = to.y * 100 + 50;
  const ang = Math.atan2(y2 - y1, x2 - x1);
  const shrink = 34;
  const ex = x2 - Math.cos(ang) * shrink, ey = y2 - Math.sin(ang) * shrink;
  const head = 30, spread = 0.42;
  const hx1 = x2 - Math.cos(ang - spread) * head, hy1 = y2 - Math.sin(ang - spread) * head;
  const hx2 = x2 - Math.cos(ang + spread) * head, hy2 = y2 - Math.sin(ang + spread) * head;
  svg.innerHTML =
    `<line x1="${x1}" y1="${y1}" x2="${ex}" y2="${ey}" stroke="rgba(129,182,76,.85)" stroke-width="17" stroke-linecap="round"/>` +
    `<polygon points="${x2},${y2} ${hx1},${hy1} ${hx2},${hy2}" fill="rgba(129,182,76,.9)"/>`;
}

function currentScore() {
  return state.analysis?.positions?.[state.ply]?.score || null;
}
function renderEvalBar() {
  const score = currentScore();
  const cp = effectiveCp(score);
  let pct = winPctWhite(cp);
  if (state.orientation === "b") pct = 100 - pct;
  $("evalWhite").style.height = pct + "%";
  const label = $("evalLabel");
  label.textContent = score ? formatEval(score) : "0.0";
  // label sits on the larger side
  label.classList.toggle("on-dark", pct < 14);
}

function renderPlayerBars() {
  const game = state.game;
  const top = state.orientation === "w" ? "b" : "w";
  const bottom = state.orientation;
  const fen = game ? game.fens[state.ply] : START_FEN;
  const cap = capturedBy(fen);
  const bal = materialBalance(fen);
  const render = (el, side) => {
    const name = game ? (side === "w" ? game.white : game.black) : (side === "w" ? "White" : "Black");
    const elo = game ? (side === "w" ? game.whiteElo : game.blackElo) : "";
    const taken = side === "w" ? cap.byWhite : cap.byBlack;
    const takenColor = side === "w" ? "b" : "w";
    const diff = side === "w" ? bal : -bal;
    let chip = "";
    if (game && state.ply === game.moves.length && game.result !== "*") {
      const won = (game.result === "1-0" && side === "w") || (game.result === "0-1" && side === "b");
      const draw = game.result === "1/2-1/2";
      chip = `<span class="result-chip${won ? " win" : ""}">${draw ? "½" : won ? "1" : "0"}</span>`;
    }
    el.innerHTML =
      `<span class="avatar">${side === "w" ? "♔" : "♚"}</span>` +
      `<span class="player-name">${esc(name)}${elo ? `<span class="player-rating">(${esc(elo)})</span>` : ""}</span>` +
      `<span class="captured">${taken.map((t) => `<img src="${pieceImg(takenColor, t)}" alt="">`).join("")}` +
      `${diff > 0 ? `<span class="material-diff">+${diff}</span>` : ""}</span>` + chip;
  };
  render($("topPlayer"), top);
  render($("bottomPlayer"), bottom);
}

/* ---------------- Engine ---------------- */
let engineWorker = null;
let engineReadyPromise = null;

function setEngineStatus(text, cls) {
  const el = $("engineStatus");
  el.textContent = text;
  el.className = "engine-status" + (cls ? " " + cls : "");
}

function makeSf16Worker() {
  // Blob wrapper: importScripts the CDN build; patch fetch so the .wasm
  // (requested by bare filename) resolves against the CDN directory.
  const code =
    "var __base=" + JSON.stringify(SF16_BASE) + ";" +
    "var __f=self.fetch.bind(self);" +
    "self.fetch=function(u,o){if(typeof u==='string'&&u.indexOf('.wasm')>-1){u=__base+u.split('/').pop();}return __f(u,o);};" +
    "importScripts(__base+'stockfish-nnue-16-single.js');";
  return new Worker(URL.createObjectURL(new Blob([code], { type: "text/javascript" })));
}

async function makeSf10Worker() {
  const res = await fetch(SF10_URL, { method: "GET" });
  if (!res.ok) throw new Error("engine download failed (" + res.status + ")");
  const code = await res.text();
  return new Worker(URL.createObjectURL(new Blob([code], { type: "text/javascript" })));
}

function waitForEngine(worker, timeoutMs) {
  return new Promise((resolve, reject) => {
    const to = setTimeout(() => reject(new Error("engine start timed out")), timeoutMs);
    const onMsg = (e) => {
      if (String(e.data).includes("readyok")) {
        clearTimeout(to);
        worker.removeEventListener("message", onMsg);
        resolve();
      }
    };
    worker.addEventListener("message", onMsg);
    worker.addEventListener("error", (e) => {
      clearTimeout(to);
      reject(new Error(e.message || "engine worker error"));
    }, { once: true });
    worker.postMessage("uci");
    worker.postMessage("setoption name MultiPV value 2");
    worker.postMessage("isready");
  });
}

async function getEngine() {
  if (engineWorker) return engineWorker;
  if (engineReadyPromise) return engineReadyPromise;
  engineReadyPromise = (async () => {
    setEngineStatus("Engine: loading Stockfish…");
    try {
      const w = makeSf16Worker();
      await waitForEngine(w, 20000);
      engineWorker = w;
      state.engineName = "Stockfish 16";
    } catch (err) {
      try {
        const w = await makeSf10Worker();
        await waitForEngine(w, 20000);
        engineWorker = w;
        state.engineName = "Stockfish 10";
      } catch (err2) {
        engineReadyPromise = null;
        setEngineStatus("Engine: failed to load", "err");
        throw new Error("Couldn't load the Stockfish engine from the CDN. Check your connection and try Analyze again — you can still browse the moves.");
      }
    }
    setEngineStatus("Engine: " + state.engineName + " ready", "ok");
    return engineWorker;
  })();
  return engineReadyPromise;
}

/* Analyze one FEN. Resolves {score:{cp,mate} white-perspective, bestUci, pv, secondScore}. */
function analyzePosition(worker, fen, depth, movetime) {
  return new Promise((resolve) => {
    const turn = fen.split(" ")[1] || "w";
    const sign = turn === "w" ? 1 : -1;
    let best = null, second = null, bestUci = null, pv = [];
    const onMsg = (e) => {
      const line = String(e.data);
      if (line.startsWith("info") && line.includes(" score ")) {
        const mpv = /multipv (\d+)/.exec(line);
        const cpM = /score cp (-?\d+)/.exec(line);
        const mateM = /score mate (-?\d+)/.exec(line);
        const pvM = / pv (.+)$/.exec(line);
        if (!cpM && !mateM) return;
        let score;
        if (mateM) {
          const rawMate = parseInt(mateM[1], 10);
          // mate 0 = side to move is already checkmated; use a sentinel so
          // the winner's sign survives (white-perspective mate score).
          score = { cp: null, mate: rawMate === 0 ? (sign > 0 ? -999 : 999) : sign * rawMate };
        } else {
          score = { cp: sign * parseInt(cpM[1], 10), mate: null };
        }
        if (!mpv || mpv[1] === "1") {
          best = score;
          if (pvM) { pv = pvM[1].trim().split(/\s+/); bestUci = pv[0]; }
        } else if (mpv[1] === "2") {
          second = score;
        }
      } else if (line.startsWith("bestmove")) {
        worker.removeEventListener("message", onMsg);
        const bm = line.split(/\s+/)[1];
        if (bm && bm !== "(none)") bestUci = bestUci || bm;
        resolve({ score: best || { cp: 0, mate: null }, bestUci, pv, secondScore: second });
      }
    };
    worker.addEventListener("message", onMsg);
    worker.postMessage("position fen " + fen);
    worker.postMessage(`go depth ${depth} movetime ${movetime}`);
  });
}

/* ---------------- Classification ---------------- */
function isSacrifice(game, i, posAfter) {
  const mv = game.moves[i];
  const moverSign = mv.color === "w" ? 1 : -1;
  const balBefore = materialBalance(mv.fenBefore) * moverSign;
  // Opponent can capture the moved piece with something cheaper (or capture
  // a piece worth >= 2 pawns more than the capturer)?
  const chess = new Chess(mv.fenAfter);
  const captures = chess.moves({ verbose: true }).filter((m) => m.to === mv.to && m.captured);
  const movedValue = PIECE_VALUES[mv.promotion || mv.piece];
  const hanging = captures.some((m) => movedValue - PIECE_VALUES[m.piece] >= 2);
  // Or the opponent actually took material on the next move:
  let lostMaterial = 0;
  const next = game.moves[i + 1];
  if (next && next.captured) {
    const balAfterReply = materialBalance(next.fenAfter) * moverSign;
    lostMaterial = balBefore - balAfterReply;
  }
  const evalAfterMover = effectiveCp(posAfter.score) * moverSign;
  return (hanging || lostMaterial >= 2) && evalAfterMover >= -120;
}

function classifyMoves(game, positions) {
  const out = [];
  for (let i = 0; i < game.moves.length; i++) {
    const mv = game.moves[i];
    const before = positions[i], after = positions[i + 1];
    if (!before || !after) { out.push(null); continue; }
    const moverSign = mv.color === "w" ? 1 : -1;
    const winBefore = mv.color === "w" ? winPctWhite(effectiveCp(before.score))
                                       : 100 - winPctWhite(effectiveCp(before.score));
    const winAfter = mv.color === "w" ? winPctWhite(effectiveCp(after.score))
                                      : 100 - winPctWhite(effectiveCp(after.score));
    const winLoss = Math.max(0, winBefore - winAfter);
    const playedUci = uciOfMove(mv);
    const isBest = before.bestUci === playedUci;
    const moveNumber = Math.floor(i / 2) + 1;
    const cpBeforeMover = effectiveCp(before.score) * moverSign;
    const mateBeforeMover = before.score.mate !== null && before.score.mate !== undefined
      ? before.score.mate * moverSign : null;

    // Gap between best and second-best (for Great)
    let gapWin = 0;
    if (before.secondScore) {
      const secondWin = mv.color === "w" ? winPctWhite(effectiveCp(before.secondScore))
                                         : 100 - winPctWhite(effectiveCp(before.secondScore));
      gapWin = winBefore - secondWin;
    }

    let cls;
    if (moveNumber <= 6 && winLoss <= 4 && !mv.san.includes("#") &&
        !(mateBeforeMover !== null && mateBeforeMover > 0) && !isSacrifice(game, i, after)) {
      cls = "book";
    } else if (isBest && gapWin >= 4 && winBefore < 95 && isSacrifice(game, i, after)) {
      cls = "brilliant";
    } else if (isBest && gapWin >= 12 && winBefore < 97) {
      cls = "great";
    } else if (isBest || mv.legalCount === 1) {
      cls = "best";
    } else if (winLoss <= 2) {
      cls = "excellent";
    } else if (winLoss <= 5) {
      cls = "good";
    } else if (winLoss >= 12 && winAfter < 80 &&
               ((mateBeforeMover !== null && mateBeforeMover > 0) || cpBeforeMover >= 300)) {
      cls = "miss";
    } else if (winLoss <= 10) {
      cls = "inaccuracy";
    } else if (winLoss <= 20) {
      cls = "mistake";
    } else {
      cls = "blunder";
    }
    out.push({
      classification: cls,
      winLoss,
      winBefore, winAfter,
      accuracy: moveAccuracy(winLoss),
      bestUci: before.bestUci,
      bestSan: before.bestUci ? sanOfUci(mv.fenBefore, before.bestUci) : null,
      evalBefore: before.score,
      evalAfter: after.score,
    });
  }
  return out;
}

function playerAccuracy(game, moveAnalysis, color) {
  const vals = [];
  game.moves.forEach((mv, i) => {
    if (mv.color === color && moveAnalysis[i]) vals.push(moveAnalysis[i].accuracy);
  });
  if (!vals.length) return null;
  return vals.reduce((a, b) => a + b, 0) / vals.length;
}

/* ---------------- Analysis run ---------------- */
async function runAnalysis() {
  const game = state.game;
  if (!game || state.analyzing) return;
  const gen = ++state.analysisGen;
  state.analyzing = true;
  $("analyzeBtn").disabled = true;
  $("cancelBtn").classList.remove("is-hidden");
  $("analysisError").classList.add("is-hidden");
  $("progressWrap").classList.remove("is-hidden");

  let worker;
  try {
    worker = await getEngine();
  } catch (err) {
    showAnalysisError(err.message);
    finishAnalysisUi();
    return;
  }

  const { depth, movetime } = DEPTHS[$("depthSelect").value] || DEPTHS.normal;
  const positions = new Array(game.fens.length).fill(null);
  state.analysis = { positions, moves: [], accuracy: { w: null, b: null } };
  worker.postMessage("ucinewgame");

  for (let i = 0; i < game.fens.length; i++) {
    if (gen !== state.analysisGen) { // cancelled / superseded
      worker.postMessage("stop");
      return;
    }
    positions[i] = await analyzePosition(worker, game.fens[i], depth, movetime);
    const pct = Math.round(((i + 1) / game.fens.length) * 100);
    $("progressFill").style.width = pct + "%";
    $("progressText").textContent = `Analyzing… ${i + 1}/${game.fens.length} positions`;
    // Live-update classifications for moves analyzed so far
    state.analysis.moves = classifyMoves(game, positions);
    state.analysis.accuracy = {
      w: playerAccuracy(game, state.analysis.moves, "w"),
      b: playerAccuracy(game, state.analysis.moves, "b"),
    };
    renderReview(false);
    renderBoard();
  }

  if (gen !== state.analysisGen) return;
  state.analysis.moves = classifyMoves(game, positions);
  state.analysis.accuracy = {
    w: playerAccuracy(game, state.analysis.moves, "w"),
    b: playerAccuracy(game, state.analysis.moves, "b"),
  };
  finishAnalysisUi();
  renderReview(true);
  renderBoard();
  saveReview();
}

function finishAnalysisUi() {
  state.analyzing = false;
  $("analyzeBtn").disabled = false;
  $("analyzeBtn").textContent = state.analysis ? "Re-analyze" : "Analyze";
  $("cancelBtn").classList.add("is-hidden");
  $("progressWrap").classList.add("is-hidden");
}
function showAnalysisError(msg) {
  const el = $("analysisError");
  el.textContent = msg;
  el.classList.remove("is-hidden");
}

/* ---------------- Review rendering ---------------- */
function coachComment() {
  const game = state.game;
  if (!game) return "Load a game and hit Analyze — I'll review every move.";
  if (!state.analysis) return "Game loaded. Hit Analyze and I'll review every move with Stockfish.";
  if (state.ply === 0) {
    const opening = game.opening ? ` ${esc(game.opening)}${game.eco ? " (" + esc(game.eco) + ")" : ""}.` : "";
    return `Let's review ${esc(game.white)} vs ${esc(game.black)}.${opening} Step through the moves — I'll flag the brilliant finds and the blunders.`;
  }
  const mv = game.moves[state.ply - 1];
  const a = state.analysis.moves[state.ply - 1];
  const who = mv.color === "w" ? game.white : game.black;
  if (!a) return `${esc(who)} played ${esc(mv.san)}.`;
  const cls = CLASSIFICATIONS[a.classification];
  const evalTxt = formatEval(a.evalAfter);
  const phrases = {
    brilliant: `Brilliant!! ${mv.san} — a sound sacrifice the engine loves.`,
    great: `Great find! ${mv.san} was the move that held everything together.`,
    best: `${mv.san} is the best move.`,
    excellent: `${mv.san} is an excellent move, nearly as good as the engine's choice.`,
    good: `${mv.san} is a good, solid move.`,
    book: `${mv.san} is a book move — known opening theory.`,
    inaccuracy: `${mv.san} is an inaccuracy.`,
    mistake: `${mv.san} is a mistake.`,
    miss: `${mv.san} misses a winning chance.`,
    blunder: `${mv.san} is a blunder.`,
  };
  let text = phrases[a.classification] || `${mv.san}.`;
  if (a.bestSan && a.bestSan !== mv.san &&
      ["inaccuracy", "mistake", "miss", "blunder", "good", "excellent"].includes(a.classification)) {
    text += ` ${a.bestSan} was better.`;
  }
  text += ` Evaluation: ${evalTxt} (${a.evalAfter && effectiveCp(a.evalAfter) >= 0 ? "White" : "Black"} ${Math.abs(effectiveCp(a.evalAfter)) < 40 ? "is fine — roughly equal" : "is better"}).`;
  return `<span class="cls-word" style="color:${cls.color}">${esc(cls.label)}</span> · ${esc(text)}`;
}

function renderReview(scrollMoves) {
  const game = state.game;
  if (!game) return;
  $("reviewCard").classList.remove("is-hidden");
  $("reviewTitle").textContent = `${game.white} vs ${game.black}`;
  const meta = [game.result !== "*" ? game.result : "", game.opening, game.eco,
                game.date, game.termination].filter(Boolean).join(" · ");
  $("reviewMeta").textContent = meta;

  // Accuracy cards
  const acc = state.analysis?.accuracy || { w: null, b: null };
  const card = (side) => {
    const name = side === "w" ? game.white : game.black;
    const elo = side === "w" ? game.whiteElo : game.blackElo;
    const v = acc[side];
    return `<div class="accuracy-card">
      <div class="acc-name">${side === "w" ? "♔" : "♚"} ${esc(name)}</div>
      <div class="acc-rating">${elo ? esc(elo) : "&nbsp;"}</div>
      <div class="acc-value">${v === null ? "—" : v.toFixed(1) + "<small>%</small>"}</div>
      <div class="acc-label">Accuracy</div>
    </div>`;
  };
  $("accuracyRow").innerHTML = card("w") + card("b");
  $("coachText").innerHTML = coachComment();

  // Classification summary
  const counts = { w: {}, b: {} };
  CLS_ORDER.forEach((c) => { counts.w[c] = 0; counts.b[c] = 0; });
  if (state.analysis) {
    game.moves.forEach((mv, i) => {
      const a = state.analysis.moves[i];
      if (a) counts[mv.color][a.classification]++;
    });
  }
  $("summaryBox").innerHTML =
    `<table class="summary-table"><tbody>` +
    CLS_ORDER.map((c) => {
      const info = CLASSIFICATIONS[c];
      const cw = counts.w[c], cb = counts.b[c];
      return `<tr data-cls="${c}" title="Jump to first ${info.label}">
        <td class="cnt${cw ? "" : " zero"}">${cw}</td>
        <td class="cls-name"><span class="cls-icon" style="background:${info.color}">${info.icon}</span> ${info.label}</td>
        <td class="cnt${cb ? "" : " zero"}">${cb}</td>
      </tr>`;
    }).join("") + `</tbody></table>`;
  $("summaryBox").querySelectorAll("tr[data-cls]").forEach((row) => {
    row.addEventListener("click", () => {
      if (!state.analysis) return;
      const idx = state.analysis.moves.findIndex((a) => a && a.classification === row.dataset.cls);
      if (idx >= 0) gotoPly(idx + 1);
    });
  });

  renderGraph();
  renderMoveList(scrollMoves);
}

function renderGraph() {
  const svg = $("evalGraph");
  const game = state.game;
  if (!game || !state.analysis) { svg.innerHTML = ""; return; }
  const pts = state.analysis.positions.map((p, i) => {
    if (!p) return null;
    const x = game.moves.length ? (i / game.moves.length) * 100 : 0;
    const y = 36 - (winPctWhite(effectiveCp(p.score)) / 100) * 36;
    return { x, y, i };
  }).filter(Boolean);
  if (pts.length < 2) { svg.innerHTML = ""; return; }
  const line = pts.map((p) => `${p.x.toFixed(2)},${p.y.toFixed(2)}`).join(" ");
  const area = `0,36 ${line} ${pts[pts.length - 1].x.toFixed(2)},36`;
  const cur = pts.find((p) => p.i === state.ply);
  svg.innerHTML =
    `<rect x="0" y="0" width="100" height="18" fill="#403d39"/>` +
    `<rect x="0" y="18" width="100" height="18" fill="#55524d"/>` +
    `<polygon points="${area}" fill="rgba(244,244,240,.85)"/>` +
    `<polyline points="${line}" fill="none" stroke="#81b64c" stroke-width="0.7"/>` +
    (cur ? `<circle cx="${cur.x}" cy="${cur.y}" r="1.6" fill="#81b64c" stroke="#fff" stroke-width="0.5"/>` : "");
}

function renderMoveList(scroll) {
  const box = $("movesBox");
  const game = state.game;
  if (!game) { box.innerHTML = ""; return; }
  let html = "";
  for (let i = 0; i < game.moves.length; i += 2) {
    html += `<div class="move-row"><div class="move-num">${i / 2 + 1}.</div>`;
    for (const j of [i, i + 1]) {
      if (j >= game.moves.length) { html += `<div></div>`; continue; }
      const mv = game.moves[j];
      const a = state.analysis?.moves?.[j];
      const info = a ? CLASSIFICATIONS[a.classification] : null;
      html += `<button type="button" class="move-cell${state.ply === j + 1 ? " is-current" : ""}" data-ply="${j + 1}">
        ${info ? `<span class="cls-icon" style="background:${info.color}" title="${info.label}">${info.icon}</span>` : ""}
        <span class="san">${esc(mv.san)}</span>
        ${a ? `<span class="move-eval">${formatEval(a.evalAfter)}</span>` : ""}
      </button>`;
    }
    html += `</div>`;
  }
  box.innerHTML = html;
  box.querySelectorAll(".move-cell").forEach((cell) => {
    cell.addEventListener("click", () => gotoPly(parseInt(cell.dataset.ply, 10)));
  });
  if (scroll) {
    // Scroll inside the move box only — scrollIntoView would yank the whole
    // page (and the board) away on mobile.
    const cur = box.querySelector(".move-cell.is-current");
    if (cur) {
      const target = cur.offsetTop - box.clientHeight / 2 + cur.clientHeight / 2;
      box.scrollTo({ top: Math.max(0, target), behavior: "smooth" });
    }
  }
}

/* ---------------- Navigation ---------------- */
function gotoPly(ply, animate) {
  const game = state.game;
  if (!game) return;
  const target = clamp(ply, 0, game.moves.length);
  let anim = null;
  if (animate && Math.abs(target - state.ply) === 1) {
    const mv = target > state.ply ? game.moves[target - 1] : game.moves[state.ply - 1];
    anim = target > state.ply ? { from: mv.from, to: mv.to } : { from: mv.to, to: mv.from };
  }
  state.ply = target;
  renderBoard(anim);
  renderReview(true);
  updateControls();
}
function updateControls() {
  const n = state.game ? state.game.moves.length : 0;
  $("btnFirst").disabled = state.ply === 0;
  $("btnPrev").disabled = state.ply === 0;
  $("btnNext").disabled = state.ply >= n;
  $("btnLast").disabled = state.ply >= n;
}
function stopAutoplay() {
  if (state.autoplay) { clearInterval(state.autoplay); state.autoplay = null; }
  $("btnPlay").textContent = "▶";
}
function toggleAutoplay() {
  if (state.autoplay) { stopAutoplay(); return; }
  if (!state.game) return;
  if (state.ply >= state.game.moves.length) gotoPly(0);
  $("btnPlay").textContent = "⏸";
  state.autoplay = setInterval(() => {
    if (state.ply >= state.game.moves.length) { stopAutoplay(); return; }
    gotoPly(state.ply + 1, true);
  }, 1100);
}

function loadGame(pgn, opts = {}) {
  stopAutoplay();
  state.analysisGen++; // cancel any running analysis
  state.analyzing = false;
  const game = parsePgn(pgn);
  state.game = game;
  state.analysis = opts.analysis || null;
  state.ply = 0;
  if (opts.orientation) state.orientation = opts.orientation;
  else if (state.username) {
    if (game.white.toLowerCase() === state.username.toLowerCase()) state.orientation = "w";
    else if (game.black.toLowerCase() === state.username.toLowerCase()) state.orientation = "b";
  }
  $("entryCard").classList.add("is-hidden");
  document.body.classList.add("in-review");
  if (window.matchMedia("(max-width: 820px)").matches) window.scrollTo(0, 0);
  finishAnalysisUi();
  renderBoard();
  renderReview(false);
  updateControls();
  if (opts.autoAnalyze !== false && !state.analysis) runAnalysis();
  else if (state.analysis) { gotoPly(game.moves.length); }
}

/* ---------------- Entry flows ---------------- */
function showEntryError(msg) {
  const el = $("entryError");
  el.textContent = msg;
  el.classList.remove("is-hidden");
}
function clearEntryError() { $("entryError").classList.add("is-hidden"); }
function setBusy(text) {
  if (text) { $("entryBusyText").textContent = text; $("entryBusy").classList.remove("is-hidden"); }
  else $("entryBusy").classList.add("is-hidden");
}

async function fetchRecentGames(username) {
  const user = username.trim().toLowerCase();
  const archives = await fetchJson(`${API_BASE}/player/${encodeURIComponent(user)}/games/archives`);
  const months = (archives.archives || []).slice(-2).reverse(); // latest first
  if (!months.length) return [];
  let games = [];
  for (const url of months) {
    const data = await fetchJson(url);
    games = games.concat(data.games || []);
    if (games.length >= 30) break;
  }
  return games
    .filter((g) => g.rules === "chess" && g.pgn)
    .sort((a, b) => b.end_time - a.end_time)
    .slice(0, 30);
}

function renderGamesList(games, username) {
  const box = $("gamesList");
  if (!games.length) {
    box.innerHTML = `<div class="games-empty">No finished standard games found for ${esc(username)}.</div>`;
    return;
  }
  box.innerHTML = "";
  games.forEach((g) => {
    const isWhite = g.white.username.toLowerCase() === username.toLowerCase();
    const me = isWhite ? g.white : g.black;
    const opp = isWhite ? g.black : g.white;
    const won = me.result === "win";
    const draw = ["agreed", "repetition", "stalemate", "insufficient", "50move", "timevsinsufficient"].includes(me.result);
    const date = new Date(g.end_time * 1000).toLocaleDateString(undefined,
      { day: "numeric", month: "short", year: "numeric" });
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "game-row";
    btn.innerHTML =
      `<span class="color-dot ${isWhite ? "white" : "black"}" title="You played ${isWhite ? "White" : "Black"}"></span>` +
      `<span class="game-main"><span class="game-opp">vs ${esc(opp.username)} (${opp.rating})</span>` +
      `<span class="game-sub" style="display:block">${esc(g.time_class)} · ${date} · you ${me.rating}</span></span>` +
      `<span class="game-result ${won ? "win" : draw ? "" : "loss"}">${won ? "Won" : draw ? "Draw" : "Lost"}</span>`;
    btn.addEventListener("click", () => {
      clearEntryError();
      try {
        loadGame(g.pgn, { orientation: isWhite ? "w" : "b" });
      } catch (err) { showEntryError(err.message); }
    });
    box.appendChild(btn);
  });
}

async function onFetchGames() {
  clearEntryError();
  const username = $("usernameInput").value.trim();
  if (!username) { showEntryError("Enter a Chess.com username first."); return; }
  state.username = username;
  localStorage.setItem(LS_USERNAME, username);
  $("fetchGamesBtn").disabled = true;
  setBusy(`Fetching ${username}'s recent games from Chess.com…`);
  try {
    const games = await fetchRecentGames(username);
    renderGamesList(games, username);
    if (games.length && window.matchMedia("(max-width: 820px)").matches) {
      $("gamesList").scrollIntoView({ behavior: "smooth", block: "start" });
    }
  } catch (err) {
    if (err.message === "not-found") {
      showEntryError(`Chess.com has no player named "${username}". Check the spelling and try again.`);
    } else {
      showEntryError("Couldn't reach Chess.com from here. Check your connection and try again — or paste the game's PGN in the Paste PGN tab instead.");
    }
  } finally {
    $("fetchGamesBtn").disabled = false;
    setBusy(null);
  }
}

async function resolveGameLink(link) {
  const m = /chess\.com\/(?:analysis\/)?game\/(live|daily)\/(\d+)/i.exec(link) ||
            /chess\.com\/(live|daily)\/game\/(\d+)/i.exec(link) ||
            /chess\.com\/game\/(\d+)/i.exec(link);
  if (!m) throw new Error("That doesn't look like a Chess.com game link. It should look like https://www.chess.com/game/live/123456789 — or paste the PGN instead.");
  const type = m.length === 3 && isNaN(m[1]) ? m[1].toLowerCase() : "live";
  const id = m[m.length - 1];

  // 1) Callback endpoint tells us the players; then find the game in an archive.
  let players = [];
  try {
    const data = await fetchJson(`https://www.chess.com/callback/${type}/game/${id}`);
    const h = data?.game?.pgnHeaders || {};
    players = [h.White, h.Black].filter(Boolean);
  } catch (_) { /* fall through to username search */ }

  // 2) Search archives of known players (or the entered username).
  const candidates = players.length ? players
    : ($("usernameInput").value.trim() ? [$("usernameInput").value.trim()] : []);
  for (const player of candidates) {
    const games = await fetchRecentGames(player).catch(() => []);
    const hit = games.find((g) => (g.url || "").endsWith("/" + id));
    if (hit) return hit.pgn;
  }
  throw new Error("Couldn't resolve that game link automatically. Enter your username in the Username tab and pick the game from your list, or paste the PGN in the Paste PGN tab.");
}

async function onLoadLink() {
  clearEntryError();
  const link = $("linkInput").value.trim();
  if (!link) { showEntryError("Paste a Chess.com game link first."); return; }
  $("loadLinkBtn").disabled = true;
  setBusy("Resolving game link…");
  try {
    const pgn = await resolveGameLink(link);
    state.username = $("usernameInput").value.trim() || state.username;
    loadGame(pgn, {});
  } catch (err) {
    showEntryError(err.message);
  } finally {
    $("loadLinkBtn").disabled = false;
    setBusy(null);
  }
}

function onLoadPgn() {
  clearEntryError();
  const pgn = $("pgnInput").value.trim();
  if (!pgn) { showEntryError("Paste a PGN first."); return; }
  try {
    loadGame(pgn, {});
  } catch (err) {
    showEntryError(err.message);
  }
}

/* ---------------- Saved reviews (localStorage) ---------------- */
function loadSaved() {
  try { return JSON.parse(localStorage.getItem(LS_SAVED) || "[]"); }
  catch (_) { return []; }
}
function saveReview() {
  const game = state.game;
  if (!game || !state.analysis) return;
  const entry = {
    id: Date.now(),
    title: `${game.white} vs ${game.black}`,
    sub: [game.result, game.opening, game.date].filter(Boolean).join(" · "),
    accuracy: state.analysis.accuracy,
    pgn: game.pgn,
    orientation: state.orientation,
    username: state.username,
    analysis: state.analysis,
  };
  let saved = loadSaved().filter((s) => s.pgn !== entry.pgn);
  saved.unshift(entry);
  saved = saved.slice(0, 20);
  try {
    localStorage.setItem(LS_SAVED, JSON.stringify(saved));
  } catch (_) {
    // Quota: keep fewer
    try { localStorage.setItem(LS_SAVED, JSON.stringify(saved.slice(0, 5))); } catch (_) {}
  }
  renderSaved();
}
function renderSaved() {
  const saved = loadSaved();
  $("savedSection").classList.toggle("is-hidden", saved.length === 0);
  const box = $("savedList");
  box.innerHTML = "";
  saved.forEach((s) => {
    const row = document.createElement("div");
    row.className = "saved-row";
    const accTxt = s.accuracy && s.accuracy.w !== null
      ? ` · ${s.accuracy.w.toFixed(0)}% / ${s.accuracy.b.toFixed(0)}%` : "";
    row.innerHTML =
      `<button type="button" class="saved-open">
         <span class="saved-title">${esc(s.title)}</span>
         <span class="saved-sub">${esc(s.sub || "")}${accTxt}</span>
       </button>
       <button type="button" class="saved-del" title="Delete saved review">✕</button>`;
    row.querySelector(".saved-open").addEventListener("click", () => {
      clearEntryError();
      state.username = s.username || state.username;
      try {
        loadGame(s.pgn, { orientation: s.orientation, analysis: s.analysis, autoAnalyze: false });
      } catch (err) { showEntryError(err.message); }
    });
    row.querySelector(".saved-del").addEventListener("click", () => {
      localStorage.setItem(LS_SAVED, JSON.stringify(loadSaved().filter((x) => x.id !== s.id)));
      renderSaved();
    });
    box.appendChild(row);
  });
}

/* ---------------- Wiring ---------------- */
function init() {
  const savedUser = localStorage.getItem(LS_USERNAME) || "Mitra567";
  $("usernameInput").value = savedUser;
  state.username = savedUser;

  document.querySelectorAll(".tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("is-active", t === tab));
      document.querySelectorAll(".tab-page").forEach((p) =>
        p.classList.toggle("is-hidden", p.dataset.page !== tab.dataset.tab));
      clearEntryError();
    });
  });

  $("fetchGamesBtn").addEventListener("click", onFetchGames);
  $("usernameInput").addEventListener("keydown", (e) => { if (e.key === "Enter") onFetchGames(); });
  $("loadLinkBtn").addEventListener("click", onLoadLink);
  $("linkInput").addEventListener("keydown", (e) => { if (e.key === "Enter") onLoadLink(); });
  $("loadPgnBtn").addEventListener("click", onLoadPgn);
  $("newGameBtn").addEventListener("click", () => {
    stopAutoplay();
    document.body.classList.remove("in-review");
    $("entryCard").classList.remove("is-hidden");
    renderSaved();
    if (window.matchMedia("(max-width: 820px)").matches) window.scrollTo(0, 0);
    else $("entryCard").scrollIntoView({ behavior: "smooth", block: "start" });
  });

  // Mobile Review | Moves tabs
  document.querySelectorAll(".review-tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      document.querySelectorAll(".review-tab").forEach((t) =>
        t.classList.toggle("is-active", t === tab));
      $("reviewCard").dataset.mobileTab = tab.dataset.rtab;
      if (tab.dataset.rtab === "moves") renderMoveList(true);
    });
  });

  // Swipe left/right on the board to step through moves (mobile)
  let touchX = null, touchY = null;
  const boardWrap = $("boardWrap");
  boardWrap.addEventListener("touchstart", (e) => {
    touchX = e.changedTouches[0].clientX;
    touchY = e.changedTouches[0].clientY;
  }, { passive: true });
  boardWrap.addEventListener("touchend", (e) => {
    if (touchX === null || !state.game) return;
    const dx = e.changedTouches[0].clientX - touchX;
    const dy = e.changedTouches[0].clientY - touchY;
    touchX = touchY = null;
    if (Math.abs(dx) < 42 || Math.abs(dx) < Math.abs(dy) * 1.4) return;
    stopAutoplay();
    gotoPly(state.ply + (dx < 0 ? 1 : -1), true);
  }, { passive: true });

  $("analyzeBtn").addEventListener("click", runAnalysis);
  $("cancelBtn").addEventListener("click", () => {
    state.analysisGen++;
    if (engineWorker) engineWorker.postMessage("stop");
    finishAnalysisUi();
    $("progressText").textContent = "";
  });

  $("btnFirst").addEventListener("click", () => { stopAutoplay(); gotoPly(0); });
  $("btnPrev").addEventListener("click", () => { stopAutoplay(); gotoPly(state.ply - 1, true); });
  $("btnNext").addEventListener("click", () => { stopAutoplay(); gotoPly(state.ply + 1, true); });
  $("btnLast").addEventListener("click", () => { stopAutoplay(); gotoPly(state.game ? state.game.moves.length : 0); });
  $("btnPlay").addEventListener("click", toggleAutoplay);
  $("btnFlip").addEventListener("click", flipBoard);
  $("btnArrow").addEventListener("click", () => {
    state.showArrow = !state.showArrow;
    $("btnArrow").classList.toggle("is-on", state.showArrow);
    $("btnArrow").setAttribute("aria-pressed", String(state.showArrow));
    renderArrowAndBadge();
  });
  $("evalGraph").addEventListener("click", (e) => {
    if (!state.game) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const frac = (e.clientX - rect.left) / rect.width;
    gotoPly(Math.round(frac * state.game.moves.length));
  });

  document.addEventListener("keydown", (e) => {
    if (/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName || "")) return;
    if (e.key === "ArrowLeft") { stopAutoplay(); gotoPly(state.ply - 1, true); }
    else if (e.key === "ArrowRight") { stopAutoplay(); gotoPly(state.ply + 1, true); }
    else if (e.key === "Home") gotoPly(0);
    else if (e.key === "End") gotoPly(state.game ? state.game.moves.length : 0);
    else if (e.key.toLowerCase() === "f") flipBoard();
    else if (e.key === " ") { e.preventDefault(); toggleAutoplay(); }
  });

  if (typeof Chess === "undefined") {
    showEntryError("The chess library failed to load from its CDN. Check your connection and reload the page.");
  }
  renderBoard();
  renderSaved();
  updateControls();
}

function flipBoard() {
  state.orientation = state.orientation === "w" ? "b" : "w";
  renderBoard();
}

document.addEventListener("DOMContentLoaded", init);
