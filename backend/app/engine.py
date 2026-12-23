from __future__ import annotations

import os
import shutil
from pathlib import Path
from typing import Any

import chess
import chess.engine

STOCKFISH_DOWNLOAD_URL = "https://stockfishchess.org/download/"
ENGINE_TIMEOUT_SECONDS = 60.0


class StockfishNotFoundError(RuntimeError):
    """Raised when no usable Stockfish executable is configured or discoverable."""


def discover_stockfish() -> Path | None:
    configured_path = os.environ.get("STOCKFISH_PATH", "").strip().strip('"')
    if configured_path:
        path = Path(configured_path).expanduser()
        if path.is_file():
            return path.resolve()
        return None

    for name in ("stockfish", "stockfish.exe"):
        found = shutil.which(name)
        if found:
            return Path(found).resolve()

    # Official Windows archives use CPU-specific names, so check PATH directories
    # without assuming a fixed installation folder or executable filename.
    for directory in os.environ.get("PATH", "").split(os.pathsep):
        if not directory:
            continue
        try:
            matches = sorted(Path(directory).expanduser().glob("stockfish*.exe"))
        except OSError:
            continue
        for candidate in matches:
            if candidate.is_file():
                return candidate.resolve()
    return None


def _score_fields(score: chess.engine.PovScore) -> tuple[str, int | None, int | None]:
    white_score = score.pov(chess.WHITE)
    mate = white_score.mate()
    if mate is not None:
        label = f"#{mate}" if mate > 0 else f"-#{abs(mate)}"
        return label, None, mate

    centipawns = white_score.score()
    if centipawns is None:
        return "unknown", None, None
    return f"{centipawns / 100:+.2f}", centipawns, None


def _candidate_info(board: chess.Board, info: dict[str, Any]) -> dict[str, Any] | None:
    pv = info.get("pv", [])
    if not pv:
        return None
    score = info.get("score")
    evaluation, evaluation_cp, evaluation_mate = _score_fields(score) if score else ("unknown", None, None)
    pv_board = board.copy()
    pv_san: list[str] = []
    for move in pv:
        pv_san.append(pv_board.san(move))
        pv_board.push(move)
    return {
        "best_move": board.san(pv[0]),
        "best_move_uci": pv[0].uci(),
        "evaluation": evaluation,
        "evaluation_cp": evaluation_cp,
        "evaluation_mate": evaluation_mate,
        "principal_variation": pv_san,
        "principal_variation_uci": [move.uci() for move in pv],
        "depth": info.get("depth", 0),
    }


def analyse_board(board: chess.Board, depth: int) -> dict[str, Any]:
    executable = discover_stockfish()
    if executable is None:
        raise StockfishNotFoundError(
            "Stockfish was not found. Download the free official Windows build from "
            f"{STOCKFISH_DOWNLOAD_URL} and set STOCKFISH_PATH to the extracted engine executable, "
            "or add its folder to PATH, then restart the ChessMate backend."
        )

    with chess.engine.SimpleEngine.popen_uci(str(executable), timeout=ENGINE_TIMEOUT_SECONDS) as engine:
        multipv_supported = "MultiPV" in engine.options
        infos = engine.analyse(board, chess.engine.Limit(depth=depth), multipv=3) if multipv_supported else engine.analyse(board, chess.engine.Limit(depth=depth))

    if not isinstance(infos, list):
        infos = [infos]
    candidates = [candidate for info in infos if (candidate := _candidate_info(board, info)) is not None]
    if not candidates:
        raise chess.engine.EngineError("The engine returned no principal variation for this position.")

    best = candidates[0]
    return {
        "best_move": best["best_move"],
        "best_move_uci": best["best_move_uci"],
        "evaluation": best["evaluation"],
        "evaluation_cp": best["evaluation_cp"],
        "evaluation_mate": best["evaluation_mate"],
        "evaluation_pov": "white",
        "principal_variation": best["principal_variation"],
        "principal_variation_uci": best["principal_variation_uci"],
        "depth": best["depth"] or depth,
        "candidates": candidates[:3],
    }
