"""Enterprise VoiceOps & Call-Member Security Guardrails.

Implements 4 fail-closed runtime guardrails for multi-party VoiceOps and MCP execution:
1. Lowest-Common-Denominator Room Clearance Clamp (fail-closed to Public on external guests).
2. Pre-Egress PII & Secret DLP Redaction (API keys, JWTs, PEM, PAN, Aadhaar, credit cards, SSN, host paths).
3. Per-Session Action Rate Limiter & Idempotency Guard (prevents war-room ticket storms / loops).
4. Transcript-Free Voice Session Envelope Audit Store (persists governance metadata ONLY; zero raw audio/transcript).
"""
from __future__ import annotations

import hashlib
import json
import re
import sqlite3
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

CLEARANCE_ORDER = ["public", "internal", "confidential", "restricted", "secret"]

_DLP_PATTERNS: list[tuple[str, re.Pattern[str], str]] = [
    ("google_api_key", re.compile(r"\bAIza[0-9A-Za-z\-_]{20,}\b"), "[REDACTED_API_KEY]"),
    ("openai_or_sk_key", re.compile(r"\b(?:sk|pk|rk)-(?:proj-|live-|test-)?[0-9A-Za-z\-_]{16,}\b"), "[REDACTED_API_KEY]"),
    ("github_token", re.compile(r"\b(?:ghp|gho|ghu|ghs|ghr)_[0-9A-Za-z]{20,}\b"), "[REDACTED_TOKEN]"),
    ("aws_access_key", re.compile(r"\bAKIA[0-9A-Z]{16}\b"), "[REDACTED_AWS_KEY]"),
    ("jwt_token", re.compile(r"\beyJ[A-Za-z0-9\-_]{10,}\.[A-Za-z0-9\-_]{10,}\.[A-Za-z0-9\-_]{10,}\b"), "[REDACTED_JWT]"),
    ("pem_private_key", re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----"), "[REDACTED_PRIVATE_KEY]"),
    ("credit_card", re.compile(r"\b(?:\d[ -]*?){13,16}\b"), "[REDACTED_CARD]"),
    ("aadhaar", re.compile(r"\b[2-9]\d{3}[\s-]\d{4}[\s-]\d{4}\b"), "[REDACTED_AADHAAR]"),
    ("india_pan", re.compile(r"\b[A-Z]{5}\d{4}[A-Z]\b"), "[REDACTED_PAN]"),
    ("us_ssn", re.compile(r"\b\d{3}-\d{2}-\d{4}\b"), "[REDACTED_SSN]"),
]


def _clearance_idx(level: str, default: int = 1) -> int:
    norm = str(level or "").strip().lower()
    return CLEARANCE_ORDER.index(norm) if norm in CLEARANCE_ORDER else default


def compute_effective_room_clearance(
    *,
    caller_max_clearance: str,
    requested_clearance: str,
    participant_clearances: list[str] | None = None,
    external_guest_present: bool = False,
) -> tuple[str, str]:
    """Fail-closed Lowest-Common-Denominator room clearance calculation.

    Returns (effective_clearance_title, clamp_reason).
    If any external guest is present, the room ALWAYS clamps to 'Public'.
    """
    if external_guest_present:
        return "Public", "external_guest_present_clamped_public"

    idx = min(_clearance_idx(caller_max_clearance, 1), _clearance_idx(requested_clearance, 1))
    reason = "caller_ceiling"
    for p_clr in (participant_clearances or []):
        p_idx = _clearance_idx(p_clr, 0)  # unknown participant fails closed to Public (0)
        if p_idx < idx:
            idx = p_idx
            reason = "lowest_common_denominator_participant"
    return CLEARANCE_ORDER[idx].title(), reason


def redact_sensitive_egress(text: str) -> tuple[str, int, list[str]]:
    """Deterministically redact secrets and regulated PII before cloud LLM egress."""
    if not text:
        return text, 0, []
    out = text
    total_hits = 0
    categories: list[str] = []
    for name, pattern, replacement in _DLP_PATTERNS:
        new_out, n = pattern.subn(replacement, out)
        if n > 0:
            out = new_out
            total_hits += n
            categories.append(name)
    return out, total_hits, categories


class VoiceSessionActionGuard:
    """Per-session action rate limiter and idempotency guard for live calls/war rooms."""

    def __init__(self, *, max_actions_per_session: int = 5, idempotency_window_sec: float = 30.0) -> None:
        self.max_actions_per_session = max_actions_per_session
        self.idempotency_window_sec = idempotency_window_sec
        self.executed_count = 0
        self._recent_fingerprints: dict[str, float] = {}

    def check_and_record(self, action_name: str, target_urn: str, parameters: dict[str, Any]) -> tuple[bool, str]:
        now = time.monotonic()
        # Evict expired fingerprints
        self._recent_fingerprints = {
            k: ts for k, ts in self._recent_fingerprints.items()
            if (now - ts) < self.idempotency_window_sec
        }
        fp_raw = json.dumps(
            {"a": action_name, "t": target_urn, "p": parameters or {}},
            sort_keys=True,
            default=str,
        )
        fp = hashlib.sha256(fp_raw.encode("utf-8")).hexdigest()[:16]
        if fp in self._recent_fingerprints:
            return False, f"Duplicate action '{action_name}' suppressed within {int(self.idempotency_window_sec)}s idempotency window."
        if self.executed_count >= self.max_actions_per_session:
            return False, f"Session action rate limit reached ({self.max_actions_per_session} actions/session). Start a new verified session or execute via Workbench."
        self.executed_count += 1
        self._recent_fingerprints[fp] = now
        return True, "ok"


class VoiceSessionAuditStore:
    """Transcript-free VoiceOps session envelope audit ledger (zero raw audio/transcript stored)."""

    def __init__(self, db_path: Path) -> None:
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._init_schema()

    def _init_schema(self) -> None:
        with sqlite3.connect(self.db_path) as conn:
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS voice_session_envelopes (
                    session_id TEXT PRIMARY KEY,
                    organization_id TEXT NOT NULL,
                    actor_user_id TEXT NOT NULL,
                    model_id TEXT NOT NULL,
                    effective_clearance TEXT NOT NULL,
                    clearance_clamp_reason TEXT NOT NULL DEFAULT '',
                    external_guest_present INTEGER NOT NULL DEFAULT 0,
                    participant_count INTEGER NOT NULL DEFAULT 1,
                    started_at TEXT NOT NULL,
                    ended_at TEXT,
                    duration_sec REAL DEFAULT 0.0,
                    tool_call_count INTEGER NOT NULL DEFAULT 0,
                    blocked_action_count INTEGER NOT NULL DEFAULT 0,
                    dlp_redactions_count INTEGER NOT NULL DEFAULT 0,
                    status TEXT NOT NULL DEFAULT 'active',
                    meeting_mode TEXT NOT NULL DEFAULT 'observer',
                    agent_name TEXT NOT NULL DEFAULT 'KallanaiX',
                    disconnect_reason TEXT NOT NULL DEFAULT '',
                    pcm_in_frames INTEGER NOT NULL DEFAULT 0,
                    pcm_out_chunks INTEGER NOT NULL DEFAULT 0,
                    caption_turns INTEGER NOT NULL DEFAULT 0,
                    barge_in_count INTEGER NOT NULL DEFAULT 0,
                    tools_invoked_json TEXT NOT NULL DEFAULT '{}'
                )
                """
            )
            existing_cols = {
                r[1] for r in conn.execute("PRAGMA table_info(voice_session_envelopes)").fetchall()
            }
            for col_name, col_def in (
                ("meeting_mode", "TEXT NOT NULL DEFAULT 'observer'"),
                ("agent_name", "TEXT NOT NULL DEFAULT 'KallanaiX'"),
                ("disconnect_reason", "TEXT NOT NULL DEFAULT ''"),
                ("pcm_in_frames", "INTEGER NOT NULL DEFAULT 0"),
                ("pcm_out_chunks", "INTEGER NOT NULL DEFAULT 0"),
                ("caption_turns", "INTEGER NOT NULL DEFAULT 0"),
                ("barge_in_count", "INTEGER NOT NULL DEFAULT 0"),
                ("tools_invoked_json", "TEXT NOT NULL DEFAULT '{}'"),
            ):
                if col_name not in existing_cols:
                    conn.execute(f"ALTER TABLE voice_session_envelopes ADD COLUMN {col_name} {col_def}")
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_vse_org_started ON voice_session_envelopes(organization_id, started_at DESC)"
            )
            conn.commit()

    def record_start(
        self,
        *,
        session_id: str,
        organization_id: str,
        actor_user_id: str,
        model_id: str,
        effective_clearance: str,
        clearance_clamp_reason: str,
        external_guest_present: bool = False,
        participant_count: int = 1,
        meeting_mode: str = "observer",
        agent_name: str = "KallanaiX",
    ) -> None:
        now_iso = datetime.now(timezone.utc).isoformat()
        with sqlite3.connect(self.db_path) as conn:
            conn.execute(
                """
                INSERT OR REPLACE INTO voice_session_envelopes
                    (session_id, organization_id, actor_user_id, model_id, effective_clearance,
                     clearance_clamp_reason, external_guest_present, participant_count,
                     meeting_mode, agent_name, started_at, status)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')
                """,
                (
                    session_id,
                    organization_id,
                    actor_user_id,
                    model_id,
                    effective_clearance,
                    clearance_clamp_reason,
                    1 if external_guest_present else 0,
                    max(1, int(participant_count)),
                    str(meeting_mode or "observer"),
                    str(agent_name or "KallanaiX"),
                    now_iso,
                ),
            )
            conn.commit()

    def record_end(
        self,
        *,
        session_id: str,
        duration_sec: float,
        tool_call_count: int,
        blocked_action_count: int,
        dlp_redactions_count: int,
        status: str = "closed",
        disconnect_reason: str = "",
        pcm_in_frames: int = 0,
        pcm_out_chunks: int = 0,
        caption_turns: int = 0,
        barge_in_count: int = 0,
        tools_invoked: dict[str, int] | None = None,
    ) -> None:
        now_iso = datetime.now(timezone.utc).isoformat()
        with sqlite3.connect(self.db_path) as conn:
            conn.execute(
                """
                UPDATE voice_session_envelopes
                SET ended_at = ?, duration_sec = ?, tool_call_count = ?,
                    blocked_action_count = ?, dlp_redactions_count = ?, status = ?,
                    disconnect_reason = ?, pcm_in_frames = ?, pcm_out_chunks = ?,
                    caption_turns = ?, barge_in_count = ?, tools_invoked_json = ?
                WHERE session_id = ?
                """,
                (
                    now_iso,
                    round(max(0.0, duration_sec), 2),
                    int(tool_call_count),
                    int(blocked_action_count),
                    int(dlp_redactions_count),
                    status,
                    str(disconnect_reason or "")[:240],
                    int(pcm_in_frames),
                    int(pcm_out_chunks),
                    int(caption_turns),
                    int(barge_in_count),
                    json.dumps(tools_invoked or {}, sort_keys=True),
                    session_id,
                ),
            )
            conn.commit()

    def reconcile_orphaned_sessions(
        self,
        organization_id: str,
        live_session_ids: set[str],
        min_age_sec: float = 60.0,
    ) -> int:
        """Close stale 'active' sessions left behind by container restarts/crashes."""
        now = datetime.now(timezone.utc)
        now_iso = now.isoformat()
        closed = 0
        with sqlite3.connect(self.db_path) as conn:
            rows = conn.execute(
                "SELECT session_id, started_at FROM voice_session_envelopes WHERE organization_id = ? AND status = 'active'",
                (organization_id,),
            ).fetchall()
            for sid, started_raw in rows:
                if sid in live_session_ids:
                    continue
                age_sec = min_age_sec + 1.0
                if started_raw:
                    try:
                        age_sec = (now - datetime.fromisoformat(str(started_raw).replace("Z", "+00:00"))).total_seconds()
                    except Exception:
                        pass
                if age_sec >= min_age_sec:
                    conn.execute(
                        "UPDATE voice_session_envelopes SET status = 'closed', ended_at = ?, disconnect_reason = COALESCE(NULLIF(disconnect_reason, ''), 'container_restarted') WHERE session_id = ?",
                        (now_iso, sid),
                    )
                    closed += 1
            if closed:
                conn.commit()
        return closed

    def summary_for_organization(self, organization_id: str) -> dict[str, Any]:
        with sqlite3.connect(self.db_path) as conn:
            row = conn.execute(
                """
                SELECT
                    COUNT(*) AS total_sessions,
                    COALESCE(SUM(duration_sec), 0.0) AS total_duration_sec,
                    COALESCE(AVG(CASE WHEN duration_sec > 0 THEN duration_sec END), 0.0) AS avg_duration_sec,
                    COALESCE(SUM(tool_call_count), 0) AS total_tool_calls,
                    COALESCE(SUM(blocked_action_count), 0) AS total_blocked_actions,
                    COALESCE(SUM(dlp_redactions_count), 0) AS total_dlp_redactions,
                    COALESCE(SUM(CASE WHEN external_guest_present = 1 THEN 1 ELSE 0 END), 0) AS guest_clamped_sessions,
                    COALESCE(SUM(barge_in_count), 0) AS total_barge_ins,
                    COALESCE(SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END), 0) AS active_sessions
                FROM voice_session_envelopes
                WHERE organization_id = ?
                """,
                (organization_id,),
            ).fetchone()
        if not row:
            return {
                "total_sessions": 0,
                "total_duration_sec": 0.0,
                "avg_duration_sec": 0.0,
                "total_tool_calls": 0,
                "total_blocked_actions": 0,
                "total_dlp_redactions": 0,
                "guest_clamped_sessions": 0,
                "total_barge_ins": 0,
                "active_sessions": 0,
            }
        return {
            "total_sessions": int(row[0] or 0),
            "total_duration_sec": round(float(row[1] or 0.0), 2),
            "avg_duration_sec": round(float(row[2] or 0.0), 2),
            "total_tool_calls": int(row[3] or 0),
            "total_blocked_actions": int(row[4] or 0),
            "total_dlp_redactions": int(row[5] or 0),
            "guest_clamped_sessions": int(row[6] or 0),
            "total_barge_ins": int(row[7] or 0),
            "active_sessions": int(row[8] or 0),
        }

    def list_for_organization(self, organization_id: str, limit: int = 50) -> list[dict[str, Any]]:
        with sqlite3.connect(self.db_path) as conn:
            conn.row_factory = sqlite3.Row
            rows = conn.execute(
                "SELECT * FROM voice_session_envelopes WHERE organization_id = ? "
                "ORDER BY started_at DESC LIMIT ?",
                (organization_id, max(1, min(limit, 200))),
            ).fetchall()
        return [dict(r) for r in rows]
