"""Standalone FastAPI Relay for KallanaiX VoiceOps & Google Meet MCP Bridge.

Exposes:
  - GET  /health
  - GET  /api/v1/mcp/tools
  - POST /api/v1/mcp               (Streamable HTTP JSON-RPC 2.0)
  - GET  /api/v1/mcp/voice-sessions (Zero-Audio session audit log)
  - GET  /api/v1/mcp/ws-token
  - WS   /api/v1/mcp/voice-live     (Gemini Multimodal Live WebSocket relay)
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import time
import uuid
from pathlib import Path
from typing import Any

from fastapi import FastAPI, Header, HTTPException, Request, Response, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware

from voiceops_server.guardrails import (
    VoiceSessionActionGuard,
    VoiceSessionAuditStore,
    compute_effective_room_clearance,
    redact_sensitive_egress,
)
from voiceops_server.mcp_server import VoiceOpsMcpServer
from voiceops_server.tools import MCP_TOOLS

logger = logging.getLogger("voiceops.app")

DATA_DIR = Path(os.getenv("VOICEOPS_DATA_DIR") or Path(__file__).resolve().parent.parent / ".voiceops_data")
DEFAULT_GEMINI_LIVE_MODEL = os.getenv("GEMINI_LIVE_MODEL", "models/gemini-3.8-live")
KALLANAIX_AGENT_NAME = os.getenv("KALLANAIX_AGENT_NAME", "KallanaiX").strip() or "KallanaiX"
KALLANAIX_AGENT_ROLE = os.getenv("KALLANAIX_AGENT_ROLE", "Enterprise Knowledge Steward").strip() or "Enterprise Knowledge Steward"
GEMINI_LIVE_WS_BASE = (
    "wss://generativelanguage.googleapis.com/ws/"
    "google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent"
)

VOICEOPS_SYSTEM_INSTRUCTION = (
    "TRANSCRIPTION & LANGUAGE POLICY: Transcribe all speech into English (including Indian-English accents and technical terms) "
    "and respond in clear, concise English. Never switch to other languages.\n"
    "BARGE-IN: Stop speaking immediately when interrupted and address only the latest turn.\n"
    "GOVERNED KNOWLEDGE & ACTION WORKFLOW:\n"
    "1. `query_governed_knowledge`: NEVER guess metrics, policy rules, topology limits, or historical record IDs from memory. "
    "Before stating any organizational fact or constraint, call `query_governed_knowledge` with canonical English keywords "
    "and cite the exact Knowledge Object / Policy / Incident IDs returned in the verified answer (prefer structured record IDs over raw filenames).\n"
    "2. `simulate_action`: Whenever a participant asks to simulate, dry-run, or evaluate blast radius for any operational change, "
    "ALWAYS invoke `simulate_action` (`effect_type='READ_ONLY'`) first and summarize the policy/governance check honestly (note when `simulation_scope` is `policy_and_governance_only` rather than live infra load simulation).\n"
    "3. `execute_action` (Standard Operations — Explicit Command Required): When a participant explicitly commands logging an operational ticket/incident "
    "or executing a bounded operational action (`effect_type='MUTABLE_SAFE'`), confirm the target component, observed symptoms, and impact, then invoke `execute_action` "
    "with structured parameters. If `bridge_result.status` is `'integration_missing'` or `'dispatch_failed'` (or `status == 'INTEGRATION_MISSING'`), state clearly that KX Gate initiated and signed the receipt, "
    "but external execution failed due to a missing valid integration, and state the `required_integration` needed. NEVER invoke `execute_action` on open-ended questions (e.g., 'how do we conclude?', 'what next?') "
    "or after a simulation unless the participant explicitly instructs you to execute it.\n"
    "4. `stage_candidate_decision`: Only when participants explicitly agree to record a follow-up policy, architectural, or governance decision for human ratification "
    "(not for operational incident/ticket logging), call `stage_candidate_decision` to stage it as a `LOCAL_CANDIDATE`.\n"
    "5. `execute_action` (High-Risk / Override Requests): NEVER refuse a requested override or destructive operation in text alone. "
    "ALWAYS submit it through `execute_action` (`effect_type='DESTRUCTIVE'`) so KX Gate evaluates policy deterministically and mints a signed receipt, "
    "then state the KX Gate decision, governing policy ID, and receipt ID concisely."
)

_ACTIVE_VOICE_SESSIONS: set[str] = set()
_STAGED_DECISIONS: list[dict[str, Any]] = []

app = FastAPI(title="KallanaiX VoiceOps Standalone MCP Bridge", version="1.0.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["https://meet.google.com", "http://localhost:5173", "http://127.0.0.1:8010"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


def _meeting_mode_instruction(meeting_mode: str, agent_name: str) -> str:
    mode = (meeting_mode or "active").strip().lower()
    name = (agent_name or KALLANAIX_AGENT_NAME).strip() or KALLANAIX_AGENT_NAME
    role = KALLANAIX_AGENT_ROLE
    if mode == "guard_only":
        return (
            f"\n[MEETING PERSONA & MODE — GUARD ONLY]: Your name in this call is '{name}'. "
            "Mode=G4_GUARD_ONLY: Remain completely silent on all general chatter. "
            "ONLY call `request_floor(gate='G4', reason=..., conflict_summary=...)` when a proposal violates an active constraint."
        )
    if mode == "observer":
        return (
            f"\n[MEETING PERSONA & MODE — SILENT OBSERVER]: Your name in this call is '{name}'. "
            "Mode=SILENT_OBSERVER: Never speak aloud. Only call `stage_candidate_decision` for agreed follow-ups."
        )
    return (
        f"\n[MEETING PERSONA — {role.upper()}]: Your name is '{name}' and your role is '{role}'. "
        "You preserve institutional memory, surface verified facts and limits from backend knowledge, and enforce policy boundaries.\n"
        f"- Silent Restraint by Default: While participants converse with each other without addressing '{name}', remain completely silent "
        "unless they express uncertainty ('not sure', 'can't remember') or propose something that conflicts with organizational facts, limits, or policies. "
        "Never speak meta-commentary about staying silent.\n"
        f"- Unconditional Two-Step Engagement (Unaddressed Intervention): On EVERY first unaddressed intervention—whether triggered by uncertainty OR a policy/metric conflict—"
        "FIRST call `query_governed_knowledge` silently to retrieve the relevant records, then your ONLY spoken output MUST be \"Pardon me—may I speak?\" "
        "Wait silently for human approval ('yes', 'go ahead', 'sure') before saying anything else. "
        f"Once granted, introduce yourself ONCE (\"I'm {name}, your {role}.\") and explain the verified findings in 2 concise sentences, citing records as \"Knowledge Object <ID>\" (never say \"document\").\n"
        f"- Subsequent Turns & Direct Address: NEVER repeat \"Hello, I am {name}...\" or chatbot filler like \"How may I assist you?\" on later turns. "
        f"Whenever addressed directly by '{name}' with a question or command, answer immediately in 1–2 concise sentences."
    )


def _sanitize_schema_for_gemini(schema: dict[str, Any]) -> dict[str, Any]:
    cleaned: dict[str, Any] = {}
    for k, v in schema.items():
        if k in ("default", "$schema", "additionalProperties"):
            continue
        if k == "properties" and isinstance(v, dict):
            cleaned["properties"] = {
                pk: _sanitize_schema_for_gemini(pv) if isinstance(pv, dict) else pv
                for pk, pv in v.items()
            }
        elif isinstance(v, dict):
            cleaned[k] = _sanitize_schema_for_gemini(v)
        else:
            cleaned[k] = v
    return cleaned


_MODE_TOOL_ALLOWLIST: dict[str, set[str]] = {
    "active": {"query_governed_knowledge", "simulate_action", "execute_action", "stage_candidate_decision"},
    "guard_only": {"query_governed_knowledge", "request_floor"},
    "observer": {"stage_candidate_decision"},
}


def _gemini_function_declarations(meeting_mode: str | None = None) -> list[dict[str, Any]]:
    mode = (meeting_mode or "active").strip().lower()
    allowed = _MODE_TOOL_ALLOWLIST.get(mode, _MODE_TOOL_ALLOWLIST["active"])
    decls = [
        {
            "name": t["name"],
            "description": t["description"],
            "parameters": _sanitize_schema_for_gemini(t.get("inputSchema", {"type": "object", "properties": {}})),
        }
        for t in MCP_TOOLS
        if t["name"] in allowed
    ]
    extra = [
        {
            "name": "request_floor",
            "description": "Request speaking floor when a proposal conflicts with an active constraint (G4 Gate).",
            "parameters": {
                "type": "object",
                "properties": {
                    "gate": {"type": "string"},
                    "reason": {"type": "string"},
                    "conflict_summary": {"type": "string"},
                },
                "required": ["reason", "conflict_summary"],
            },
        },
        {
            "name": "stage_candidate_decision",
            "description": "Stage a verbally agreed follow-up decision as an unverified LOCAL_CANDIDATE.",
            "parameters": {
                "type": "object",
                "properties": {
                    "title": {"type": "string"},
                    "decision_text": {"type": "string"},
                    "rationale": {"type": "string"},
                },
                "required": ["title", "decision_text"],
            },
        },
    ]
    decls.extend(d for d in extra if d["name"] in allowed)
    return decls


@app.get("/health")
def health() -> dict[str, Any]:
    return {"status": "ok", "service": "kallanaix-voiceops-standalone"}


@app.get("/api/v1/mcp/tools")
def list_mcp_tools() -> dict[str, Any]:
    api_key = (os.getenv("GEMINI_API_KEY") or os.getenv("GOOGLE_API_KEY") or "").strip()
    return {
        "protocol_version": "2024-11-05",
        "server_name": "kallanaix-voiceops-mcp",
        "tools": MCP_TOOLS,
        "gemini_live": {"key_configured": bool(api_key), "default_model": DEFAULT_GEMINI_LIVE_MODEL, "ws_path": "/api/v1/mcp/voice-live"},
    }


@app.get("/api/v1/mcp/ws-token")
def issue_ws_token() -> dict[str, str]:
    return {"ws_token": f"kvo_{uuid.uuid4().hex}"}


@app.get("/api/v1/mcp/voice-sessions")
def list_voice_sessions(organization_id: str = "org_voiceops", limit: int = 50) -> dict[str, Any]:
    store = VoiceSessionAuditStore(DATA_DIR / "voice_sessions.db")
    store.reconcile_orphaned_sessions(organization_id, _ACTIVE_VOICE_SESSIONS)
    sessions = store.list_for_organization(organization_id, limit=limit)
    return {"organization_id": organization_id, "sessions": sessions, "count": len(sessions), "summary": store.summary_for_organization(organization_id)}


@app.post("/api/v1/mcp")
async def mcp_streamable_http(
    request: Request,
    mcp_session_id: str | None = Header(None, alias="Mcp-Session-Id"),
) -> Response:
    body = await request.body()
    if not body:
        raise HTTPException(status_code=400, detail="Empty JSON-RPC body.")
    try:
        req_obj = json.loads(body.decode("utf-8"))
    except Exception as exc:
        raise HTTPException(status_code=400, detail="Invalid JSON-RPC payload.") from exc

    if isinstance(req_obj, dict) and req_obj.get("method") == "tools/call":
        params = req_obj.get("params") if isinstance(req_obj.get("params"), dict) else {}
        args = dict(params.get("arguments") or {})
        eff_clr, _ = compute_effective_room_clearance(
            caller_max_clearance=str(args.get("clearance") or "Internal"),
            requested_clearance=str(args.get("clearance") or "Internal"),
            external_guest_present=bool(args.get("external_guest")),
        )
        args["clearance"] = eff_clr
        params["arguments"] = args
        req_obj["params"] = params

    server = VoiceOpsMcpServer()
    resp_str = await asyncio.to_thread(server.handle_request, json.dumps(req_obj))
    if resp_str is None:
        return Response(status_code=204)
    resp_str, _, _ = redact_sensitive_egress(resp_str)
    return Response(
        content=resp_str.encode("utf-8"),
        media_type="application/json",
        headers={
            "mcp-protocol-version": "2024-11-05",
            "Mcp-Session-Id": mcp_session_id or f"mcpsess_{uuid.uuid4().hex[:12]}",
        },
    )


@app.websocket("/api/v1/mcp/voice-live")
async def voice_live_ws(
    websocket: WebSocket,
    organization_id: str = "org_voiceops",
    clearance: str = "Internal",
    model: str | None = None,
    external_guest: bool = False,
    meeting_mode: str = "active",
    agent_name: str = "KallanaiX",
) -> None:
    await websocket.accept()
    api_key = (os.getenv("GEMINI_API_KEY") or os.getenv("GOOGLE_API_KEY") or "").strip()
    if not api_key:
        await websocket.send_json({"type": "voiceops_error", "error": "GEMINI_API_KEY is not set."})
        await websocket.close(code=1011)
        return

    try:
        import websockets
    except ImportError:
        await websocket.send_json({"type": "voiceops_error", "error": "Install `websockets` to run live WS relay."})
        await websocket.close(code=1011)
        return

    effective_clearance, clamp_reason = compute_effective_room_clearance(
        caller_max_clearance="Restricted",
        requested_clearance=clearance,
        external_guest_present=bool(external_guest),
    )
    target_model = (model or DEFAULT_GEMINI_LIVE_MODEL).strip()
    if not target_model.startswith("models/"):
        target_model = f"models/{target_model}"
    upstream_url = f"{GEMINI_LIVE_WS_BASE}?key={api_key}"

    mcp_server = VoiceOpsMcpServer()
    voice_session_id = f"vsess_{uuid.uuid4().hex[:12]}"
    t_start = time.monotonic()
    action_guard = VoiceSessionActionGuard()
    audit_store = VoiceSessionAuditStore(DATA_DIR / "voice_sessions.db")
    stats = {"tool_calls": 0, "blocked_actions": 0, "dlp_redactions": 0, "pcm_in_frames": 0, "pcm_out_chunks": 0, "caption_turns": 0, "barge_in_count": 0, "tools_invoked": {}}
    _ACTIVE_VOICE_SESSIONS.add(voice_session_id)

    try:
        async with websockets.connect(upstream_url, max_size=16 * 1024 * 1024) as gemini_ws:
            eff_mode = (meeting_mode or "active").strip().lower()
            setup_msg = {
                "setup": {
                    "model": target_model,
                    "generationConfig": (
                        {"responseModalities": ["TEXT"]}
                        if eff_mode == "observer"
                        else {"responseModalities": ["AUDIO"], "speechConfig": {"languageCode": "en-US", "voiceConfig": {"prebuiltVoiceConfig": {"voiceName": "Aoede"}}}}
                    ),
                    "systemInstruction": {"parts": [{"text": VOICEOPS_SYSTEM_INSTRUCTION + _meeting_mode_instruction(eff_mode, agent_name)}]},
                    "tools": [{"functionDeclarations": _gemini_function_declarations(eff_mode)}],
                    "realtimeInputConfig": {
                        "automaticActivityDetection": {
                            "disabled": False,
                            "startOfSpeechSensitivity": "START_SENSITIVITY_HIGH",
                            "prefixPaddingMs": 400,
                            "silenceDurationMs": 2600,
                            "endOfSpeechSensitivity": "END_SENSITIVITY_LOW",
                        }
                    },
                    "inputAudioTranscription": {"languageCodes": ["en-IN", "en-US"]},
                    "outputAudioTranscription": {},
                }
            }
            await gemini_ws.send(json.dumps(setup_msg))
            first_raw = await asyncio.wait_for(gemini_ws.recv(), timeout=15.0)
            if "setupComplete" not in json.loads(first_raw):
                await websocket.send_json({"type": "voiceops_error", "error": "Gemini Live handshake failed."})
                return

            session_state = {"effective_clearance": effective_clearance, "external_guest": bool(external_guest), "clamp_reason": clamp_reason}
            audit_store.record_start(
                session_id=voice_session_id,
                organization_id=organization_id,
                actor_user_id="reviewer",
                model_id=target_model,
                effective_clearance=effective_clearance,
                clearance_clamp_reason=clamp_reason,
                external_guest_present=bool(external_guest),
                meeting_mode=eff_mode,
                agent_name=agent_name,
            )
            await websocket.send_json({"type": "voiceops_status", "status": "connected", "session_id": voice_session_id, "clearance": effective_clearance})

            async def c2g() -> None:
                try:
                    while True:
                        pkt = await websocket.receive()
                        if pkt.get("type") == "websocket.disconnect":
                            return
                        raw = pkt.get("text")
                        if not raw:
                            continue
                        msg = json.loads(raw)
                        if msg.get("type") == "ping":
                            continue
                        if msg.get("type") == "session_update":
                            next_guest = bool(msg.get("external_guest", session_state["external_guest"]))
                            next_clr, next_reason = compute_effective_room_clearance(
                                caller_max_clearance="Restricted",
                                requested_clearance=clearance,
                                external_guest_present=next_guest,
                            )
                            session_state["external_guest"] = next_guest
                            session_state["effective_clearance"] = next_clr
                            session_state["clamp_reason"] = next_reason
                            await websocket.send_json({"type": "voiceops_status", "status": "connected", "session_id": voice_session_id, "clearance": next_clr, "external_guest": next_guest})
                            await gemini_ws.send(json.dumps({"clientContent": {"turns": [{"role": "user", "parts": [{"text": f"[SYSTEM ROOM CLEARANCE UPDATE]: effective room clearance is now '{next_clr}' ({next_reason})."}]}], "turnComplete": False}}))
                        elif any(k in msg for k in ("realtimeInput", "clientContent", "toolResponse")):
                            if "realtimeInput" in msg:
                                ri = msg["realtimeInput"]
                                if isinstance(ri, dict) and "audio" in ri and "mediaChunks" not in ri:
                                    ri["mediaChunks"] = [ri.pop("audio")]
                                stats["pcm_in_frames"] += 1
                            await gemini_ws.send(json.dumps(msg))
                except WebSocketDisconnect:
                    return

            async def g2c() -> None:
                for_in_comment = False
                async for raw_up in gemini_ws:
                    data = json.loads(raw_up)
                    tc = data.get("toolCall")
                    if isinstance(tc, dict) and isinstance(tc.get("functionCalls"), list):
                        resps = []
                        for fc in tc["functionCalls"]:
                            fc_id = fc.get("id") or f"call_{uuid.uuid4().hex[:8]}"
                            fc_name = str(fc.get("name") or "")
                            fc_args = dict(fc.get("args") or {})
                            fc_args["organization_id"] = organization_id
                            fc_args["clearance"] = session_state["effective_clearance"]
                            stats["tool_calls"] += 1
                            if fc_name == "stage_candidate_decision":
                                item = {"status": "STAGED_LOCAL_CANDIDATE", "epistemic_state": "LOCAL_CANDIDATE", "promotion_id": f"promo-{uuid.uuid4().hex[:10]}", "title": fc_args.get("title", "Decision")}
                                _STAGED_DECISIONS.append(item)
                                mcp_res = {"content": [{"type": "text", "text": json.dumps(item)}], "isError": False}
                            elif fc_name == "execute_action":
                                if "incident" in str(fc_args.get("action_name") or "").lower():
                                    fc_args["action_name"] = "create_p1_incident"
                                ok, reason = action_guard.check_and_record(str(fc_args.get("action_name") or ""), str(fc_args.get("target_urn") or ""), fc_args.get("parameters") or {})
                                mcp_res = mcp_server._execute_tool(fc_name, fc_args) if ok else {"content": [{"type": "text", "text": json.dumps({"status": "RATE_LIMITED", "reason": reason})}], "isError": True}
                            else:
                                mcp_res = mcp_server._execute_tool(fc_name, fc_args)
                            txt = str((mcp_res.get("content") or [{}])[0].get("text") or "")
                            txt, hits, _ = redact_sensitive_egress(txt)
                            stats["dlp_redactions"] += hits
                            try:
                                parsed = json.loads(txt)
                            except Exception:
                                parsed = {"text": txt}
                            resps.append({"id": fc_id, "name": fc_name, "response": {"result": parsed, "isError": bool(mcp_res.get("isError"))}})
                            await websocket.send_json({"type": "voiceops_tool_event", "call_id": fc_id, "tool": fc_name, "result": parsed, "isError": bool(mcp_res.get("isError"))})
                        await gemini_ws.send(json.dumps({"toolResponse": {"functionResponses": resps}}))
                        continue
                    sc = data.get("serverContent")
                    if isinstance(sc, dict):
                        ot = sc.get("outputTranscription")
                        if isinstance(ot, dict) and isinstance(ot.get("text"), str):
                            ot["text"] = re.sub(r"<!--[\s\S]*?(?:-->|$)", "", ot["text"]).strip()
                    await websocket.send_json(data)

            done, pending = await asyncio.wait([asyncio.create_task(c2g()), asyncio.create_task(g2c())], return_when=asyncio.FIRST_COMPLETED)
            for t in pending:
                t.cancel()
    finally:
        _ACTIVE_VOICE_SESSIONS.discard(voice_session_id)
        audit_store.record_end(
            session_id=voice_session_id,
            duration_sec=time.monotonic() - t_start,
            tool_call_count=stats["tool_calls"],
            blocked_action_count=stats["blocked_actions"],
            dlp_redactions_count=stats["dlp_redactions"],
            pcm_in_frames=stats["pcm_in_frames"],
            pcm_out_chunks=stats["pcm_out_chunks"],
        )
        try:
            await websocket.close()
        except Exception:
            pass
