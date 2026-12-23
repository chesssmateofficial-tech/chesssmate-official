from __future__ import annotations

import io
import hashlib
import json
import os
import re
import sqlite3
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator
from urllib.error import HTTPError, URLError
from urllib.request import Request as UrlRequest, urlopen
from urllib.parse import urlsplit

import chess
import chess.pgn
from fastapi import FastAPI, HTTPException
from fastapi.exception_handlers import request_validation_exception_handler
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field, model_validator
from fastapi.middleware.cors import CORSMiddleware

from app.engine import StockfishNotFoundError, analyse_board
from app.auth import create_auth_router, initialize_auth_schema

app = FastAPI(title="ChessMate API", version="0.1.0")
DATABASE_PATH = Path(os.environ.get("CHESSMATE_DB_PATH", Path(__file__).resolve().parents[1] / "data" / "chessmate.sqlite3"))


@contextmanager
def database_connection() -> Iterator[sqlite3.Connection]:
    DATABASE_PATH.parent.mkdir(parents=True, exist_ok=True)
    connection = sqlite3.connect(DATABASE_PATH, timeout=10)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA foreign_keys = ON")
    try:
        yield connection
        connection.commit()
    except Exception:
        connection.rollback()
        raise
    finally:
        connection.close()


def initialize_database() -> None:
    with database_connection() as connection:
        connection.execute("""
            CREATE TABLE IF NOT EXISTS games (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                pgn TEXT NOT NULL,
                current_fen TEXT NOT NULL,
                cursor INTEGER NOT NULL DEFAULT 0,
                white TEXT NOT NULL DEFAULT 'White',
                black TEXT NOT NULL DEFAULT 'Black',
                result TEXT NOT NULL DEFAULT '*',
                status TEXT NOT NULL DEFAULT 'in_progress',
                move_count INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )
        """)
        connection.execute("CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
        connection.execute("CREATE TABLE IF NOT EXISTS coach_cache (cache_key TEXT PRIMARY KEY, explanation TEXT NOT NULL, created_at TEXT NOT NULL)")
        connection.execute("CREATE TABLE IF NOT EXISTS training_recommendations (id TEXT PRIMARY KEY, weakness_code TEXT NOT NULL UNIQUE, title TEXT NOT NULL, reason TEXT NOT NULL, exercise TEXT NOT NULL, difficulty TEXT NOT NULL, example_count INTEGER NOT NULL, source_game_ids TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'new', updated_at TEXT NOT NULL)")
        connection.execute("CREATE TABLE IF NOT EXISTS training_attempts (id TEXT PRIMARY KEY, source_game_id TEXT REFERENCES games(id) ON DELETE SET NULL, move_number INTEGER NOT NULL, fen TEXT NOT NULL, target_uci TEXT NOT NULL, played_uci TEXT NOT NULL, success INTEGER NOT NULL, created_at TEXT NOT NULL)")
        connection.execute("CREATE INDEX IF NOT EXISTS idx_training_attempts_source ON training_attempts(source_game_id,move_number)")
        connection.execute("CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)")
        if not connection.execute("SELECT 1 FROM schema_migrations WHERE name='default-local-ollama-model-v1'").fetchone():
            model_row = connection.execute("SELECT value FROM app_settings WHERE key='ollama_model'").fetchone()
            try:
                existing_model = json.loads(model_row["value"]) if model_row else ""
            except (ValueError, TypeError):
                existing_model = ""
            if not existing_model:
                connection.execute("INSERT INTO app_settings(key,value) VALUES('ollama_model',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                                   (json.dumps("qwen2.5-coder:7b"),))
            connection.execute("INSERT INTO schema_migrations(name,applied_at) VALUES(?,?)",
                               ("default-local-ollama-model-v1", datetime.now(timezone.utc).isoformat()))
        columns = {row["name"] for row in connection.execute("PRAGMA table_info(games)")}
        migrations = {
            "current_fen": "TEXT NOT NULL DEFAULT ''", "cursor": "INTEGER NOT NULL DEFAULT 0",
            "white": "TEXT NOT NULL DEFAULT 'White'", "black": "TEXT NOT NULL DEFAULT 'Black'",
            "result": "TEXT NOT NULL DEFAULT '*'", "status": "TEXT NOT NULL DEFAULT 'in_progress'",
            "move_count": "INTEGER NOT NULL DEFAULT 0", "created_at": "TEXT NOT NULL DEFAULT ''",
            "updated_at": "TEXT NOT NULL DEFAULT ''",
            "analysis_json": "TEXT",
        }
        for name, definition in migrations.items():
            if name not in columns:
                connection.execute(f"ALTER TABLE games ADD COLUMN {name} {definition}")
        connection.execute("CREATE INDEX IF NOT EXISTS idx_games_dashboard ON games(status,updated_at)")


initialize_database()
initialize_auth_schema(database_connection)
app.include_router(create_auth_router(database_connection))


@app.exception_handler(RequestValidationError)
async def auth_validation_errors_without_input(request, exc: RequestValidationError):
    if request.url.path.startswith("/api/auth/"):
        return JSONResponse(
            status_code=422,
            content={"detail": [{"loc": list(error.get("loc", ())), "msg": error.get("msg", "Invalid input."), "type": error.get("type", "value_error")} for error in exc.errors()]},
        )
    return await request_validation_exception_handler(request, exc)

# The renderer is served only from this local Vite origin during development.
app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://127.0.0.1:5173"],
    allow_credentials=False,
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE"],
    allow_headers=["content-type"],
)


@app.get("/api/health")
def health() -> dict[str, str]:
    return {"status": "ok", "service": "chessmate-api"}


class AnalysisRequest(BaseModel):
    fen: str | None = Field(default=None, min_length=1, max_length=128)
    pgn: str | None = Field(default=None, min_length=1, max_length=1_000_000)
    depth: int = Field(default=12, ge=1, le=30)

    @model_validator(mode="after")
    def require_one_position_source(self) -> "AnalysisRequest":
        if (self.fen is None) == (self.pgn is None):
            raise ValueError("Provide exactly one of 'fen' or 'pgn'.")
        return self


class AnalysisResponse(BaseModel):
    best_move: str
    best_move_uci: str
    evaluation: str
    evaluation_cp: int | None
    evaluation_mate: int | None
    evaluation_pov: str
    principal_variation: list[str]
    principal_variation_uci: list[str]
    depth: int
    candidates: list[dict[str, Any]] = Field(default_factory=list)


class SavedGameRequest(BaseModel):
    name: str = Field(default="Untitled game", min_length=1, max_length=120)
    pgn: str = Field(min_length=1, max_length=1_000_000)
    current_fen: str = Field(min_length=1, max_length=128)
    cursor: int = Field(default=0, ge=0, le=100_000)
    analysis: dict[str, Any] | None = None


class RenameGameRequest(BaseModel):
    name: str = Field(min_length=1, max_length=120)


class SettingsRequest(BaseModel):
    settings: dict[str, Any]


class CoachRequest(BaseModel):
    fen: str = Field(min_length=1, max_length=128)
    played_move: str = Field(min_length=1, max_length=12)
    best_move: str = Field(min_length=1, max_length=12)
    evaluation_before: str = Field(max_length=24)
    evaluation_after: str = Field(max_length=24)
    classification: str = Field(default="", max_length=32)
    principal_variation: list[str] = Field(default_factory=list, max_length=24)
    level: str = Field(default="beginner", pattern="^(beginner|intermediate|advanced)$")


class TrainingAttemptRequest(BaseModel):
    source_game_id: str = Field(min_length=1, max_length=64)
    ply: int = Field(ge=1, le=100_000)
    fen: str = Field(min_length=1, max_length=128)
    target_uci: str = Field(min_length=4, max_length=5)
    played_uci: str = Field(min_length=4, max_length=5)


class RecommendationStatusRequest(BaseModel):
    status: str = Field(pattern="^(new|in_progress|completed)$")


SETTINGS_DEFAULTS: dict[str, Any] = {
    "board_theme": "green", "piece_style": "classic", "sound": True,
    "voice_enabled": False, "analysis_depth": 12, "explanation_level": "beginner",
    "board_orientation": "white", "ollama_url": "http://127.0.0.1:11434",
    "ollama_model": "qwen2.5-coder:7b",
}


def read_settings() -> dict[str, Any]:
    values = dict(SETTINGS_DEFAULTS)
    with database_connection() as connection:
        rows = connection.execute("SELECT key,value FROM app_settings").fetchall()
    for row in rows:
        try:
            values[row["key"]] = json.loads(row["value"])
        except (ValueError, TypeError):
            continue
    return values


def validate_settings(candidate: dict[str, Any]) -> dict[str, Any]:
    unknown = set(candidate) - set(SETTINGS_DEFAULTS)
    if unknown:
        raise HTTPException(status_code=422, detail=f"Unsupported settings: {', '.join(sorted(unknown))}")
    values = dict(SETTINGS_DEFAULTS)
    values.update(candidate)
    if not isinstance(values["analysis_depth"], int) or not 1 <= values["analysis_depth"] <= 30:
        raise HTTPException(status_code=422, detail="Analysis depth must be between 1 and 30.")
    if values["explanation_level"] not in {"beginner", "intermediate", "advanced"}:
        raise HTTPException(status_code=422, detail="Invalid explanation level.")
    if values["board_orientation"] not in {"white", "black"}:
        raise HTTPException(status_code=422, detail="Invalid board orientation.")
    try:
        endpoint = urlsplit(values["ollama_url"])
    except (TypeError, ValueError):
        endpoint = None
    if (endpoint is None or endpoint.scheme != "http" or endpoint.hostname not in {"127.0.0.1", "localhost", "::1"}
            or endpoint.username or endpoint.password or endpoint.query or endpoint.fragment):
        raise HTTPException(status_code=422, detail="Ollama must use a local 127.0.0.1 HTTP endpoint.")
    if not isinstance(values["ollama_model"], str) or len(values["ollama_model"]) > 128:
        raise HTTPException(status_code=422, detail="Invalid Ollama model name.")
    if not isinstance(values["sound"], bool) or not isinstance(values["voice_enabled"], bool):
        raise HTTPException(status_code=422, detail="Sound and voice settings must be boolean.")
    return values


def ollama_json(url: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    request = UrlRequest(url, data=data, headers={"Content-Type": "application/json"} if data else {})
    try:
        with urlopen(request, timeout=10 if payload is None else 180) as response:
            return json.loads(response.read().decode("utf-8"))
    except (HTTPError, URLError, TimeoutError, json.JSONDecodeError, OSError) as exc:
        raise HTTPException(status_code=503, detail=f"Local Ollama is unavailable: {exc}") from exc


def parse_saved_game(pgn: str) -> tuple[chess.pgn.Game, chess.Board]:
    try:
        validate_pgn_movetext(pgn)
        stream = io.StringIO(pgn)
        game = chess.pgn.read_game(stream)
    except (ValueError, UnicodeError) as exc:
        raise HTTPException(status_code=422, detail=f"Invalid PGN: {exc}") from exc
    if game is None:
        raise HTTPException(status_code=422, detail="PGN did not contain a game.")
    if game.errors:
        raise HTTPException(status_code=422, detail=f"PGN contains invalid moves: {game.errors[0]}")
    if chess.pgn.read_game(stream) is not None:
        raise HTTPException(status_code=422, detail="Save one PGN game per record.")
    board = game.end().board()
    if not board.is_valid():
        raise HTTPException(status_code=422, detail="PGN ends in an invalid chess position.")
    return game, board


def game_row(row: sqlite3.Row, include_pgn: bool = False, include_analysis: bool = False) -> dict[str, Any]:
    result = dict(row)
    raw_analysis = result.pop("analysis_json", None)
    result["has_analysis"] = bool(raw_analysis)
    if include_analysis:
        try:
            result["analysis"] = json.loads(raw_analysis) if raw_analysis else None
        except (ValueError, TypeError):
            result["analysis"] = None
    if not include_pgn:
        result.pop("pgn", None)
    return result


def save_game_record(game_id: str, request: SavedGameRequest, create_only: bool = False) -> dict[str, Any]:
    if not request.name.strip():
        raise HTTPException(status_code=422, detail="Game name cannot be empty.")
    game, final_board = parse_saved_game(request.pgn)
    move_count = sum(1 for _ in game.mainline_moves())
    if request.cursor > move_count:
        raise HTTPException(status_code=422, detail="Current move cursor exceeds the PGN move count.")
    try:
        current_board = game.board()
        for index, move in enumerate(game.mainline_moves()):
            if index >= request.cursor:
                break
            current_board.push(move)
        saved_fen_board = chess.Board(request.current_fen)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=f"Invalid current FEN: {exc}") from exc
    if not saved_fen_board.is_valid():
        raise HTTPException(status_code=422, detail="Current FEN describes an invalid chess position.")
    # Validate board state against the saved cursor while tolerating different FEN
    # en-passant serialization rules between chess.js and python-chess.
    if (saved_fen_board.board_fen() != current_board.board_fen() or saved_fen_board.turn != current_board.turn
            or saved_fen_board.castling_rights != current_board.castling_rights
            or saved_fen_board.ep_square != current_board.ep_square):
        raise HTTPException(status_code=422, detail="Current FEN does not match the PGN move cursor.")
    headers = game.headers
    result = headers.get("Result", "*")
    completed = result in {"1-0", "0-1", "1/2-1/2"} or final_board.is_game_over()
    analysis_json = None
    if request.analysis is not None:
        if not isinstance(request.analysis.get("annotations", {}), dict) or not isinstance(request.analysis.get("position_analyses", []), list):
            raise HTTPException(status_code=422, detail="Game analysis must contain annotations and position analyses in the expected format.")
        analysis_json = json.dumps(request.analysis, separators=(",", ":"), ensure_ascii=False)
        if len(analysis_json.encode("utf-8")) > 3_000_000:
            raise HTTPException(status_code=413, detail="Stored game analysis exceeds the size limit.")
    now = datetime.now(timezone.utc).isoformat()
    with database_connection() as connection:
        existing = connection.execute("SELECT created_at FROM games WHERE id = ?", (game_id,)).fetchone()
        if create_only and existing:
            raise HTTPException(status_code=409, detail="Game already exists.")
        created_at = existing["created_at"] if existing else now
        connection.execute("""
            INSERT INTO games (id,name,pgn,current_fen,cursor,white,black,result,status,move_count,created_at,updated_at,analysis_json)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(id) DO UPDATE SET name=excluded.name,pgn=excluded.pgn,current_fen=excluded.current_fen,
                cursor=excluded.cursor,white=excluded.white,black=excluded.black,result=excluded.result,
                status=excluded.status,move_count=excluded.move_count,updated_at=excluded.updated_at,
                analysis_json=COALESCE(excluded.analysis_json,games.analysis_json)
        """, (game_id, request.name.strip(), request.pgn, saved_fen_board.fen(), request.cursor,
              headers.get("White", "White"), headers.get("Black", "Black"), result,
              "completed" if completed else "in_progress", move_count, created_at, now, analysis_json))
        row = connection.execute("SELECT * FROM games WHERE id = ?", (game_id,)).fetchone()
    return game_row(row, include_pgn=True)


@app.get("/api/games")
def list_saved_games() -> list[dict[str, Any]]:
    with database_connection() as connection:
        rows = connection.execute("SELECT * FROM games ORDER BY updated_at DESC").fetchall()
    return [game_row(row) for row in rows]


def get_saved_game(game_id: str) -> dict[str, Any]:
    with database_connection() as connection:
        row = connection.execute("SELECT * FROM games WHERE id = ?", (game_id,)).fetchone()
    if row is None:
        raise HTTPException(status_code=404, detail="Saved game was not found.")
    return game_row(row, include_pgn=True, include_analysis=True)


@app.get("/api/games/{game_id}")
def load_saved_game(game_id: str) -> dict[str, Any]:
    return get_saved_game(game_id)


@app.post("/api/games", status_code=201)
def create_saved_game(request: SavedGameRequest) -> dict[str, Any]:
    return save_game_record(str(uuid.uuid4()), request, create_only=True)


@app.put("/api/games/{game_id}")
def update_saved_game(game_id: str, request: SavedGameRequest) -> dict[str, Any]:
    try:
        uuid.UUID(game_id)
    except (ValueError, AttributeError) as exc:
        raise HTTPException(status_code=422, detail="Invalid game ID.") from exc
    return save_game_record(game_id, request)


@app.patch("/api/games/{game_id}/name")
def rename_saved_game(game_id: str, request: RenameGameRequest) -> dict[str, Any]:
    if not request.name.strip():
        raise HTTPException(status_code=422, detail="Game name cannot be empty.")
    with database_connection() as connection:
        cursor = connection.execute("UPDATE games SET name = ?, updated_at = ? WHERE id = ?",
                                    (request.name.strip(), datetime.now(timezone.utc).isoformat(), game_id))
        if cursor.rowcount == 0:
            raise HTTPException(status_code=404, detail="Saved game was not found.")
    return get_saved_game(game_id)


@app.delete("/api/games/{game_id}", status_code=204)
def delete_saved_game(game_id: str) -> None:
    with database_connection() as connection:
        cursor = connection.execute("DELETE FROM games WHERE id = ?", (game_id,))
        if cursor.rowcount == 0:
            raise HTTPException(status_code=404, detail="Saved game was not found.")
        recommendations = connection.execute("SELECT id,source_game_ids FROM training_recommendations").fetchall()
        for recommendation in recommendations:
            source_ids = json.loads(recommendation["source_game_ids"])
            if game_id in source_ids:
                source_ids.remove(game_id)
                connection.execute("UPDATE training_recommendations SET source_game_ids=?,updated_at=? WHERE id=?",
                                   (json.dumps(source_ids), datetime.now(timezone.utc).isoformat(), recommendation["id"]))
    refresh_training_recommendations()


def _read_analyzed_records() -> list[dict[str, Any]]:
    with database_connection() as connection:
        rows = connection.execute("SELECT id,name,pgn,result,status,created_at,updated_at,analysis_json FROM games WHERE status='completed' AND analysis_json IS NOT NULL ORDER BY updated_at DESC").fetchall()
    records = []
    for row in rows:
        try:
            game, _ = parse_saved_game(row["pgn"])
            analysis = json.loads(row["analysis_json"])
            if not isinstance(analysis.get("annotations"), dict) or not isinstance(analysis.get("position_analyses"), list):
                continue
            game_date = row["created_at"][:10]
            pgn_date = game.headers.get("Date", "")
            try:
                game_date = datetime.strptime(pgn_date, "%Y.%m.%d").date().isoformat()
            except (ValueError, TypeError):
                pass
            records.append({**dict(row), "game": game, "analysis": analysis, "game_date": game_date})
        except (HTTPException, ValueError, TypeError, json.JSONDecodeError):
            continue
    return records


def _move_annotation(analysis: dict[str, Any], ply: int) -> dict[str, Any] | None:
    annotations = analysis.get("annotations", {})
    return annotations.get(str(ply), annotations.get(ply)) if isinstance(annotations, dict) else None


def _record_weakness_examples(records: list[dict[str, Any]], side: str = "all") -> dict[str, list[dict[str, Any]]]:
    examples: dict[str, list[dict[str, Any]]] = {"large_engine_losses": [], "opening_decisions": [], "endgame_decisions": []}
    for record in records:
        game = record["game"]
        position_analyses = record["analysis"].get("position_analyses", [])
        board = game.board()
        for ply, move in enumerate(game.mainline_moves(), start=1):
            mover_color = board.turn
            annotation = _move_annotation(record["analysis"], ply)
            if side != "all" and mover_color != (chess.WHITE if side == "white" else chess.BLACK):
                board.push(move)
                continue
            if annotation and annotation.get("type") in {"inaccuracy", "mistake", "blunder"}:
                previous = position_analyses[ply - 1] if ply - 1 < len(position_analyses) else None
                played_uci = move.uci()
                if annotation.get("loss", 0) >= 100 and previous and previous.get("best_move_uci") != played_uci:
                    example = {"game_id": record["id"], "game": record["name"], "move_number": (ply + 1) // 2,
                               "side": "White" if mover_color else "Black", "played": board.san(move),
                               "loss_cp": annotation["loss"], "classification": annotation["type"]}
                    examples["large_engine_losses"].append(example)
                    if ply <= 20:
                        examples["opening_decisions"].append(example)
                    if len(board.piece_map()) <= 12:
                        examples["endgame_decisions"].append(example)
            board.push(move)
    return examples


def _weakness_payload(records: list[dict[str, Any]], side: str = "all") -> list[dict[str, Any]]:
    explanations = {
        "large_engine_losses": ("Large engine-line misses", "At least two analyzed moves lost 1.00 pawn or more versus a different Stockfish best move.", "Compare the engine continuation with your candidate and check forcing replies before committing.", "Intermediate"),
        "opening_decisions": ("Opening move quality", "At least two early-game decisions lost 1.00 pawn or more versus the engine choice.", "Practice developing minor pieces and keeping the king safe while checking forcing replies.", "Beginner"),
        "endgame_decisions": ("Endgame decisions", "At least two analyzed positions with 12 or fewer pieces had a move loss of 1.00 pawn or more.", "Practice king activity, pawn races, and converting material advantages.", "Intermediate"),
    }
    found = []
    for code, evidence in _record_weakness_examples(records, side).items():
        if len(evidence) < 2:
            continue
        title, reason, exercise, difficulty = explanations[code]
        found.append({"weakness_code": code, "title": title, "reason": reason, "exercise": exercise,
                      "difficulty": difficulty, "example_count": len(evidence), "source_game_ids": sorted({item["game_id"] for item in evidence}),
                      "examples": evidence[:8]})
    return found


@app.get("/api/dashboard")
def performance_dashboard(side: str = "white", outcome: str = "all", date_from: str | None = None,
                          date_to: str | None = None) -> dict[str, Any]:
    if side not in {"white", "black"} or outcome not in {"all", "wins", "losses", "draws"}:
        raise HTTPException(status_code=422, detail="Use a white or black side and an all/wins/losses/draws outcome.")
    for value in (date_from, date_to):
        if value:
            try:
                datetime.strptime(value, "%Y-%m-%d")
            except ValueError as exc:
                raise HTTPException(status_code=422, detail="Dates must use YYYY-MM-DD.") from exc
    records = _read_analyzed_records()
    selected = []
    counts = {"brilliant": 0, "good": 0, "interesting": 0, "inaccuracy": 0, "mistake": 0, "blunder": 0}
    wins = losses = draws = 0
    recent = []
    monthly: dict[str, dict[str, int]] = {}
    color = chess.WHITE if side == "white" else chess.BLACK
    for record in records:
        day = record["game_date"]
        if date_from and day < date_from or date_to and day > date_to:
            continue
        result = record["result"]
        perspective = ("draws" if result == "1/2-1/2" else
                       "wins" if result in {"1-0", "0-1"} and ((result == "1-0") == (side == "white")) else
                       "losses" if result in {"1-0", "0-1"} else "unknown")
        if outcome != "all" and perspective != outcome:
            continue
        selected.append(record)
        game = record["game"]
        local_counts = {key: 0 for key in counts}
        move_board = game.board()
        for ply, move in enumerate(game.mainline_moves(), start=1):
            mover_color = move_board.turn
            if mover_color != color:
                move_board.push(move)
                continue
            annotation = _move_annotation(record["analysis"], ply)
            if annotation and annotation.get("type") in counts:
                counts[annotation["type"]] += 1
                local_counts[annotation["type"]] += 1
            move_board.push(move)
        if perspective == "wins": wins += 1
        elif perspective == "losses": losses += 1
        elif perspective == "draws": draws += 1
        recent.append({"id": record["id"], "name": record["name"], "date": day, "result": result,
                       "outcome": perspective, "counts": local_counts})
        period = day[:7] if day else "unknown"
        summary = monthly.setdefault(period, {"games": 0, "blunders": 0, "mistakes": 0, "inaccuracies": 0})
        summary["games"] += 1
        summary["blunders"] += local_counts["blunder"]
        summary["mistakes"] += local_counts["mistake"]
        summary["inaccuracies"] += local_counts["inaccuracy"]
    weaknesses = _weakness_payload(selected, side)
    return {"side": side, "outcome": outcome, "total_games_analyzed": len(selected), "wins": wins,
            "losses": losses, "draws": draws, "average_accuracy": None, "classification_counts": counts,
            "common_weaknesses": weaknesses, "recent_performance": recent[:10],
            "improvement_by_month": [{"month": month, **summary} for month, summary in sorted(monthly.items())]}


def _training_mistakes(records: list[dict[str, Any]]) -> list[dict[str, Any]]:
    mistakes = []
    for record in records:
        board = record["game"].board()
        position_analyses = record["analysis"].get("position_analyses", [])
        for ply, move in enumerate(record["game"].mainline_moves(), start=1):
            mover_color = board.turn
            annotation = _move_annotation(record["analysis"], ply)
            position = position_analyses[ply - 1] if ply - 1 < len(position_analyses) else None
            if annotation and annotation.get("type") in {"inaccuracy", "mistake", "blunder"} and position and position.get("best_move_uci"):
                mistakes.append({"id": f"{record['id']}:{ply}", "source_game_id": record["id"], "game": record["name"],
                                 "ply": ply, "move_number": (ply + 1) // 2, "side": "white" if mover_color else "black",
                                 "fen": board.fen(), "played": board.san(move), "played_uci": move.uci(),
                                 "best_move": position.get("best_move"), "best_move_uci": position["best_move_uci"],
                                 "evaluation": position.get("evaluation"), "classification": annotation["type"],
                                 "loss_cp": annotation.get("loss", 0)})
            board.push(move)
    return mistakes[:500]


@app.get("/api/training")
def get_training_data() -> dict[str, Any]:
    records = _read_analyzed_records()
    with database_connection() as connection:
        recommendations = [dict(row) for row in connection.execute("SELECT * FROM training_recommendations WHERE example_count>0 ORDER BY example_count DESC,title").fetchall()]
        attempts = connection.execute("SELECT source_game_id,move_number,COUNT(*) AS attempts,SUM(success) AS successes FROM training_attempts WHERE source_game_id IS NOT NULL GROUP BY source_game_id,move_number").fetchall()
    progress = {f"{row['source_game_id']}:{row['move_number']}": {"attempts": row["attempts"], "successes": row["successes"]} for row in attempts}
    return {"mistakes": _training_mistakes(records), "recommendations": recommendations, "progress": progress}


@app.post("/api/training/recommendations/refresh")
def refresh_training_recommendations() -> list[dict[str, Any]]:
    recommendations = _weakness_payload(_read_analyzed_records())
    now = datetime.now(timezone.utc).isoformat()
    with database_connection() as connection:
        active_codes = {item["weakness_code"] for item in recommendations}
        for row in connection.execute("SELECT id,weakness_code FROM training_recommendations").fetchall():
            if row["weakness_code"] not in active_codes:
                connection.execute("UPDATE training_recommendations SET example_count=0,source_game_ids='[]',updated_at=? WHERE id=?",
                                   (now, row["id"]))
        for recommendation in recommendations:
            source_ids = recommendation["source_game_ids"]
            recommendation_id = recommendation["weakness_code"]
            connection.execute("""INSERT INTO training_recommendations(id,weakness_code,title,reason,exercise,difficulty,example_count,source_game_ids,status,updated_at)
                VALUES(?,?,?,?,?,?,?,?, 'new',?) ON CONFLICT(weakness_code) DO UPDATE SET title=excluded.title,reason=excluded.reason,
                exercise=excluded.exercise,difficulty=excluded.difficulty,example_count=excluded.example_count,
                source_game_ids=excluded.source_game_ids,updated_at=excluded.updated_at""",
                (recommendation_id, recommendation_id, recommendation["title"], recommendation["reason"], recommendation["exercise"],
                 recommendation["difficulty"], recommendation["example_count"], json.dumps(source_ids), now))
        rows = connection.execute("SELECT * FROM training_recommendations WHERE example_count>0 ORDER BY example_count DESC,title").fetchall()
    return [dict(row) for row in rows]


@app.patch("/api/training/recommendations/{recommendation_id}")
def update_training_recommendation(recommendation_id: str, request: RecommendationStatusRequest) -> dict[str, Any]:
    with database_connection() as connection:
        cursor = connection.execute("UPDATE training_recommendations SET status=?,updated_at=? WHERE id=?",
                                    (request.status, datetime.now(timezone.utc).isoformat(), recommendation_id))
        if cursor.rowcount == 0:
            raise HTTPException(status_code=404, detail="Training recommendation was not found.")
        row = connection.execute("SELECT * FROM training_recommendations WHERE id=?", (recommendation_id,)).fetchone()
    return dict(row)


@app.post("/api/training/attempts", status_code=201)
def save_training_attempt(request: TrainingAttemptRequest) -> dict[str, Any]:
    record = next((item for item in _read_analyzed_records() if item["id"] == request.source_game_id), None)
    if record is None:
        raise HTTPException(status_code=404, detail="The analyzed source game is no longer available.")
    moves = list(record["game"].mainline_moves())
    if request.ply > len(moves):
        raise HTTPException(status_code=422, detail="The move number is outside the source game.")
    board = record["game"].board()
    for move in moves[:request.ply - 1]:
        board.push(move)
    if board.fen() != request.fen:
        raise HTTPException(status_code=422, detail="Training FEN does not match the selected saved-game position.")
    positions = record["analysis"].get("position_analyses", [])
    if request.ply - 1 >= len(positions) or not positions[request.ply - 1]:
        raise HTTPException(status_code=422, detail="Engine analysis is unavailable for this move.")
    position = positions[request.ply - 1]
    if position.get("best_move_uci") != request.target_uci:
        raise HTTPException(status_code=422, detail="Training target does not match saved engine analysis.")
    try:
        played = chess.Move.from_uci(request.played_uci)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail="Invalid UCI move.") from exc
    if played not in board.legal_moves:
        raise HTTPException(status_code=422, detail="Training attempt is not a legal move.")
    success = request.played_uci == request.target_uci
    attempt_id = str(uuid.uuid4())
    now = datetime.now(timezone.utc).isoformat()
    with database_connection() as connection:
        connection.execute("INSERT INTO training_attempts(id,source_game_id,move_number,fen,target_uci,played_uci,success,created_at) VALUES(?,?,?,?,?,?,?,?)",
                           (attempt_id, request.source_game_id, request.ply, request.fen, request.target_uci, request.played_uci, int(success), now))
    return {"id": attempt_id, "success": success, "target_uci": request.target_uci, "played_uci": request.played_uci, "created_at": now}


_PGN_TAG_LINE = re.compile(r'^\s*\[[A-Za-z][A-Za-z0-9_]*\s+"(?:\\.|[^"\\])*"\]\s*$', re.MULTILINE)
_PGN_MOVETEXT_TOKEN = re.compile(
    r"""\s+|
        \d+\.(?:\.\.)?|
        1-0|0-1|1/2-1/2|\*|
        \$\d+|\(|\)|e\.p\.|!\?|\?!|!!|\?\?|!|\?|
        O-O(?:-O)?[+#]?|0-0(?:-0)?[+#]?|--|
        [KQRBN](?:[a-h][1-8]?|[1-8][a-h]?|[a-h1-8]{2})?x?[a-h][1-8](?:=[QRBN])?[+#]?[!?]{0,2}|
        [a-h](?:x[a-h])?[1-8](?:=[QRBN])?[+#]?[!?]{0,2}
    """,
    re.VERBOSE,
)


def validate_pgn_movetext(pgn: str) -> None:
    movetext = _PGN_TAG_LINE.sub(" ", pgn)
    movetext = re.sub(r"\{[^}]*\}", " ", movetext, flags=re.DOTALL)
    movetext = re.sub(r";[^\r\n]*", " ", movetext)
    position = 0
    for match in _PGN_MOVETEXT_TOKEN.finditer(movetext):
        if movetext[position:match.start()].strip():
            raise HTTPException(status_code=422, detail="PGN contains unrecognized movetext.")
        position = match.end()
    if movetext[position:].strip():
        raise HTTPException(status_code=422, detail="PGN contains unrecognized movetext.")


def board_from_request(request: AnalysisRequest) -> chess.Board:
    if request.fen is not None:
        try:
            board = chess.Board(request.fen)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=f"Invalid FEN: {exc}") from exc
        if not board.is_valid():
            raise HTTPException(status_code=422, detail="FEN describes an invalid chess position.")
        return board

    try:
        pgn = request.pgn or ""
        validate_pgn_movetext(pgn)
        game = chess.pgn.read_game(io.StringIO(pgn))
    except (ValueError, UnicodeError) as exc:
        raise HTTPException(status_code=422, detail=f"Invalid PGN: {exc}") from exc
    if game is None:
        raise HTTPException(status_code=422, detail="PGN did not contain a chess game.")
    if game.errors:
        raise HTTPException(status_code=422, detail=f"PGN contains invalid moves: {game.errors[0]}")

    board = game.end().board()
    if not board.is_valid():
        raise HTTPException(status_code=422, detail="PGN ends in an invalid chess position.")
    return board


@app.post("/api/analyze", response_model=AnalysisResponse)
def analyze_position(request: AnalysisRequest) -> AnalysisResponse:
    board = board_from_request(request)
    try:
        result = analyse_board(board, request.depth)
    except StockfishNotFoundError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except TimeoutError as exc:
        raise HTTPException(status_code=503, detail="Stockfish timed out while analysing the position.") from exc
    except OSError as exc:
        raise HTTPException(status_code=503, detail=f"Could not start Stockfish: {exc}") from exc
    except chess.engine.EngineError as exc:
        raise HTTPException(status_code=502, detail=f"Stockfish analysis failed: {exc}") from exc
    return AnalysisResponse(**result)


@app.get("/api/settings")
def get_settings() -> dict[str, Any]:
    return read_settings()


@app.put("/api/settings")
def put_settings(request: SettingsRequest) -> dict[str, Any]:
    values = validate_settings(request.settings)
    with database_connection() as connection:
        for key, value in values.items():
            connection.execute("INSERT INTO app_settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                               (key, json.dumps(value)))
    return values


@app.get("/api/coach/status")
def coach_status() -> dict[str, Any]:
    settings = read_settings()
    tags = ollama_json(f"{settings['ollama_url'].rstrip('/')}/api/tags")
    models = [model.get("name", "") for model in tags.get("models", []) if isinstance(model, dict)]
    return {"available": True, "models": models, "configured_model": settings["ollama_model"],
            "configured_model_available": settings["ollama_model"] in models}


@app.post("/api/coach/explain")
def explain_move(request: CoachRequest) -> dict[str, Any]:
    try:
        board = chess.Board(request.fen)
        if not board.is_valid():
            raise ValueError("invalid board")
        board.parse_san(request.best_move)
        played = board.parse_san(request.played_move)
        if request.principal_variation and request.principal_variation[0] != request.best_move:
            raise ValueError("principal variation does not start with the best move")
        pv_board = board.copy()
        for san in request.principal_variation:
            pv_board.push_san(san)
        side = "White" if board.turn else "Black"
        board.push(played)
    except (ValueError, chess.InvalidMoveError, chess.IllegalMoveError, chess.AmbiguousMoveError) as exc:
        raise HTTPException(status_code=422, detail="The FEN and played move do not describe a legal chess move.") from exc
    settings = read_settings()
    model = settings["ollama_model"].strip()
    if not model:
        raise HTTPException(status_code=503, detail="Choose an installed local Ollama model in Settings first.")
    data = {"fen": request.fen, "side": side, "played_move": request.played_move,
            "best_move": request.best_move, "evaluation_before": request.evaluation_before,
            "evaluation_after": request.evaluation_after, "classification": request.classification,
            "principal_variation": request.principal_variation, "level": request.level}
    cache_key = hashlib.sha256(json.dumps([model, data], sort_keys=True).encode()).hexdigest()
    with database_connection() as connection:
        cached = connection.execute("SELECT explanation FROM coach_cache WHERE cache_key=?", (cache_key,)).fetchone()
    if cached:
        return {"explanation": cached["explanation"], "cached": True}
    level_instructions = {
        "beginner": "Use simple English, define chess terms briefly, and be concise.",
        "intermediate": "Discuss tactics, development, threats, and positional ideas as supported.",
        "advanced": "Discuss strategic concepts and only variations present in the supplied principal variation.",
    }
    prompt = ("You are a local chess coach explaining one completed ChessMate move. Use only the supplied facts. "
              "Do not invent evaluations, legal moves, tactical lines, threats, or engine results. "
              "If a claim is not supported by these facts, say that the data is insufficient. "
              f"{level_instructions[request.level]} Return concise plain text with these sections: What happened; "
              "Why the move was good or bad; Best move and why it is better; Chess principle; Beginner explanation; "
              "One practical lesson. You may describe a variation only by quoting the supplied principal variation.\n"
              + json.dumps(data, ensure_ascii=False))
    response = ollama_json(f"{settings['ollama_url'].rstrip('/')}/api/generate",
                           {"model": model, "prompt": prompt, "stream": False,
                            "options": {"temperature": 0.2, "num_predict": 384}})
    explanation = response.get("response")
    if not isinstance(explanation, str) or not explanation.strip():
        raise HTTPException(status_code=502, detail="Ollama returned an empty explanation.")
    with database_connection() as connection:
        connection.execute("INSERT OR REPLACE INTO coach_cache(cache_key,explanation,created_at) VALUES(?,?,?)",
                           (cache_key, explanation.strip(), datetime.now(timezone.utc).isoformat()))
    return {"explanation": explanation.strip(), "cached": False}
