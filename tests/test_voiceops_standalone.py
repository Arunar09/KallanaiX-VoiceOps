from __future__ import annotations

import json
from pathlib import Path

from fastapi.testclient import TestClient

from voiceops_server.app import app
from voiceops_server.guardrails import (
    VoiceSessionAuditStore,
    compute_effective_room_clearance,
    redact_sensitive_egress,
)
from voiceops_server.mcp_server import VoiceOpsMcpServer


def test_clearance_clamping_and_guest_override() -> None:
    eff, reason = compute_effective_room_clearance(
        caller_max_clearance="Restricted",
        requested_clearance="Confidential",
        external_guest_present=True,
    )
    assert eff == "Public"
    assert "external_guest" in reason


def test_pre_egress_dlp_redaction() -> None:
    text = "Using key sk-1234567890abcdef1234567890 and AKIAIOSFODNN7EXAMPLE"
    redacted, hits, cats = redact_sensitive_egress(text)
    assert hits >= 2
    assert "sk-1234567890" not in redacted
    assert "AKIAIOSFODNN7EXAMPLE" not in redacted
    assert "openai_or_sk_key" in cats


def test_mcp_knowledge_clearance_and_policy_gates() -> None:
    srv = VoiceOpsMcpServer()

    # Public clearance cannot see Internal/Confidential records
    pub_resp = json.loads(
        srv.handle_request(
            json.dumps(
                {
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "tools/call",
                    "params": {
                        "name": "query_governed_knowledge",
                        "arguments": {"query": "TOPO-AP-SOUTH-01", "clearance": "Public"},
                    },
                }
            )
        )
    )
    pub_payload = json.loads(pub_resp["result"]["content"][0]["text"])
    assert pub_payload["provenance"] == []
    assert pub_payload["blocked_by_clearance"] >= 1

    # Internal clearance retrieves INC-2026-1019
    int_resp = json.loads(
        srv.handle_request(
            json.dumps(
                {
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "tools/call",
                    "params": {
                        "name": "query_governed_knowledge",
                        "arguments": {"query": "INC-2026-1019", "clearance": "Internal"},
                    },
                }
            )
        )
    )
    int_payload = json.loads(int_resp["result"]["content"][0]["text"])
    assert "INC-2026-1019" in int_payload["provenance"]

    # DESTRUCTIVE failover is denied at Internal clearance
    deny_resp = json.loads(
        srv.handle_request(
            json.dumps(
                {
                    "jsonrpc": "2.0",
                    "id": 3,
                    "method": "tools/call",
                    "params": {
                        "name": "execute_action",
                        "arguments": {
                            "action_name": "trigger_prod_failover",
                            "effect_type": "DESTRUCTIVE",
                            "clearance": "Internal",
                        },
                    },
                }
            )
        )
    )
    assert deny_resp["result"]["isError"] is True
    deny_payload = json.loads(deny_resp["result"]["content"][0]["text"])
    assert deny_payload["status"] == "DENIED"
    assert deny_payload["audit_receipt_id"].startswith("act-rcpt-")

    # Unbridged MUTABLE_SAFE action fails honestly with INTEGRATION_MISSING
    unbridged = json.loads(
        srv.handle_request(
            json.dumps(
                {
                    "jsonrpc": "2.0",
                    "id": 4,
                    "method": "tools/call",
                    "params": {
                        "name": "execute_action",
                        "arguments": {
                            "action_name": "shed_non_critical_batch_traffic",
                            "effect_type": "MUTABLE_SAFE",
                            "clearance": "Internal",
                        },
                    },
                }
            )
        )
    )
    assert unbridged["result"]["isError"] is True
    assert json.loads(unbridged["result"]["content"][0]["text"])["status"] == "INTEGRATION_MISSING"


def test_http_mcp_and_zero_audio_audit_store(tmp_path: Path) -> None:
    client = TestClient(app)
    assert client.get("/health").status_code == 200
    tools_res = client.get("/api/v1/mcp/tools").json()
    assert len(tools_res["tools"]) == 5

    rpc = client.post(
        "/api/v1/mcp",
        json={
            "jsonrpc": "2.0",
            "id": 10,
            "method": "tools/call",
            "params": {
                "name": "simulate_action",
                "arguments": {"action_name": "shed_non_critical_batch_traffic", "effect_type": "READ_ONLY"},
            },
        },
    )
    assert rpc.status_code == 200
    sim = json.loads(rpc.json()["result"]["content"][0]["text"])
    assert sim["status"] == "SIMULATED_SUCCESS"
    assert sim["simulation_scope"] == "policy_and_governance_only"

    store = VoiceSessionAuditStore(tmp_path / "voice_sessions.db")
    store.record_start(
        session_id="vsess_test1",
        organization_id="org_voiceops",
        actor_user_id="reviewer",
        model_id="models/gemini-3.8-live",
        effective_clearance="Public",
        clearance_clamp_reason="External guest joined",
        external_guest_present=True,
    )
    store.record_end(
        session_id="vsess_test1",
        duration_sec=4.2,
        tool_call_count=1,
        blocked_action_count=0,
        dlp_redactions_count=0,
    )
    rows = store.list_for_organization("org_voiceops")
    assert len(rows) == 1
    assert "raw_audio" not in json.dumps(rows[0])
    assert "transcript" not in json.dumps(rows[0])
    summary = store.summary_for_organization("org_voiceops")
    assert summary["guest_clamped_sessions"] == 1
    assert summary["total_tool_calls"] == 1
