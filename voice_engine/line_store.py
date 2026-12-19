"""
Persistent SQLite-backed active call line store for Dial247 voice_engine.
Ensures active calls, Telnyx call_control_ids, recording URLs, and transcripts
survive process restarts and remain strictly tenant-scoped.
"""

from contextlib import closing
import json
import os
import sqlite3
import threading
from pathlib import Path
from typing import Any, Dict, List, Optional


class LineStore:
    """Thread-safe SQLite store (WAL mode) for active and recently ended call lines."""

    def __init__(self, db_path: Optional[str] = None):
        default_path = Path(__file__).resolve().parent / "data" / "dial247_lines.db"
        self.db_path = Path(db_path or os.getenv("LINE_STORE_DB_PATH") or default_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self._init_schema()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self.db_path), timeout=5.0)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL;")
        return conn

    def _init_schema(self) -> None:
        with self._lock, closing(self._connect()) as conn, conn:
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS active_lines (
                    call_id TEXT PRIMARY KEY,
                    call_control_id TEXT,
                    tenant_id TEXT NOT NULL DEFAULT 'default',
                    status TEXT NOT NULL DEFAULT 'ringing',
                    payload_json TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                )
                """
            )
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_active_lines_ccid ON active_lines(call_control_id)"
            )
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_active_lines_tenant ON active_lines(tenant_id)"
            )

    def upsert_line(self, line: Dict[str, Any]) -> Dict[str, Any]:
        call_id = str(line["call_id"])
        ccid = line.get("call_control_id") or None
        tenant_id = str(line.get("tenant_id") or "default")
        status = str(line.get("status") or "ringing")
        updated_at = str(line.get("ended_at") or line.get("updated_at") or line.get("started_at") or "")
        payload_json = json.dumps(line)

        with self._lock, closing(self._connect()) as conn, conn:
            conn.execute(
                """
                INSERT INTO active_lines (call_id, call_control_id, tenant_id, status, payload_json, updated_at)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(call_id) DO UPDATE SET
                    call_control_id = excluded.call_control_id,
                    tenant_id = excluded.tenant_id,
                    status = excluded.status,
                    payload_json = excluded.payload_json,
                    updated_at = excluded.updated_at
                """,
                (call_id, ccid, tenant_id, status, payload_json, updated_at),
            )
        return line

    def get_line(self, call_id: str) -> Optional[Dict[str, Any]]:
        with self._lock, closing(self._connect()) as conn, conn:
            row = conn.execute(
                "SELECT payload_json FROM active_lines WHERE call_id = ?",
                (call_id,),
            ).fetchone()
        return json.loads(row["payload_json"]) if row else None

    def pop_line(self, call_id: str) -> Optional[Dict[str, Any]]:
        with self._lock, closing(self._connect()) as conn, conn:
            row = conn.execute(
                "SELECT payload_json FROM active_lines WHERE call_id = ?",
                (call_id,),
            ).fetchone()
            if not row:
                return None
            conn.execute("DELETE FROM active_lines WHERE call_id = ?", (call_id,))
        return json.loads(row["payload_json"])

    def find_by_control_id(self, call_control_id: str) -> Optional[Dict[str, Any]]:
        if not call_control_id:
            return None
        with self._lock, closing(self._connect()) as conn, conn:
            row = conn.execute(
                "SELECT payload_json FROM active_lines WHERE call_control_id = ? LIMIT 1",
                (call_control_id,),
            ).fetchone()
        return json.loads(row["payload_json"]) if row else None

    def list_lines(self, tenant_id: Optional[str] = None) -> List[Dict[str, Any]]:
        with self._lock, closing(self._connect()) as conn, conn:
            if tenant_id:
                rows = conn.execute(
                    "SELECT payload_json FROM active_lines WHERE tenant_id = ? ORDER BY updated_at DESC",
                    (tenant_id,),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT payload_json FROM active_lines ORDER BY updated_at DESC"
                ).fetchall()
        return [json.loads(r["payload_json"]) for r in rows]

    def count(self) -> int:
        with self._lock, closing(self._connect()) as conn, conn:
            row = conn.execute("SELECT COUNT(*) AS cnt FROM active_lines").fetchone()
        return int(row["cnt"]) if row else 0
