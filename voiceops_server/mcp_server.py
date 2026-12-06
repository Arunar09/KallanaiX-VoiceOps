"""Standalone JSON-RPC 2.0 MCP Server for KallanaiX VoiceOps."""
from __future__ import annotations

import json
import time
from pathlib import Path
from typing import Any

from voiceops_server.guardrails import redact_sensitive_egress
from voiceops_server.knowledge_adapter import LocalKnowledgeStore, LocalPolicyGate
from voiceops_server.tools import MCP_TOOLS


class VoiceOpsMcpServer:
    """Implements MCP JSON-RPC 2.0 (`initialize`, `tools/list`, `tools/call`) with zero private IP."""

    def __init__(self, knowledge_dir: Path | None = None) -> None:
        self.knowledge = LocalKnowledgeStore(knowledge_dir=knowledge_dir)
        self.gate = LocalPolicyGate()

    def handle_request(self, raw_json: str) -> str | None:
        try:
            req = json.loads(raw_json)
        except json.JSONDecodeError:
            return json.dumps({"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Parse error"}})

        req_id = req.get("id")
        method = str(req.get("method") or "")
        params = req.get("params") if isinstance(req.get("params"), dict) else {}

        if req_id is None and method.startswith("notifications/"):
            return None

        if method == "initialize":
            result = {
                "protocolVersion": "2024-11-05",
                "serverInfo": {"name": "kallanaix-voiceops-mcp", "version": "1.0.0"},
                "capabilities": {"tools": {"listChanged": False}},
            }
        elif method == "tools/list":
            result = {"tools": MCP_TOOLS}
        elif method == "tools/call":
            tool_name = str(params.get("name") or "")
            args = dict(params.get("arguments") or {})
            result = self._execute_tool(tool_name, args)
        else:
            return json.dumps(
                {"jsonrpc": "2.0", "id": req_id, "error": {"code": -32601, "message": f"Method not found: {method}"}}
            )

        return json.dumps({"jsonrpc": "2.0", "id": req_id, "result": result})

    def _execute_tool(self, tool_name: str, args: dict[str, Any]) -> dict[str, Any]:
        organization_id = str(args.get("organization_id") or "org_voiceops")
        clearance = str(args.get("clearance") or "Internal")

        if tool_name == "query_governed_knowledge":
            query = str(args.get("query") or "").strip()
            if not query:
                return {"content": [{"type": "text", "text": "Error: query parameter is required."}], "isError": True}
            t0 = time.perf_counter()
            res = self.knowledge.query(query, clearance=clearance)
            res["latency_ms"] = round((time.perf_counter() - t0) * 1000.0, 2)
            res["tier_executed"] = "TIER_1_DETERMINISTIC"
            text, _, _ = redact_sensitive_egress(json.dumps(res, indent=2))
            return {"content": [{"type": "text", "text": text}], "isError": False}

        if tool_name == "get_evidence_provenance":
            cid = str(args.get("claim_id") or "").strip()
            rec = next((r for r in self.knowledge.records if r.record_id == cid), None)
            if not rec:
                return {"content": [{"type": "text", "text": f"Record '{cid}' not found."}], "isError": True}
            payload = {"record_id": rec.record_id, "title": rec.title, "clearance": rec.clearance, "source": rec.source_file, "summary": rec.summary}
            return {"content": [{"type": "text", "text": json.dumps(payload, indent=2)}], "isError": False}

        if tool_name == "evaluate_policy":
            desc = str(args.get("action_description") or "").strip()
            if not desc:
                return {"content": [{"type": "text", "text": "Error: action_description is required."}], "isError": True}
            res = self.knowledge.query(desc, clearance=clearance)
            is_violation = "forbid" in res["answer"].lower() or "must not" in res["answer"].lower()
            payload = {"evaluation": res["answer"], "provenance": res["provenance"], "is_violation": is_violation}
            return {"content": [{"type": "text", "text": json.dumps(payload, indent=2)}], "isError": False}

        if tool_name == "simulate_action":
            sim = self.gate.simulate(
                action_name=str(args.get("action_name") or "unnamed_action"),
                effect_type=str(args.get("effect_type") or "READ_ONLY"),
                clearance=clearance,
                target_urn=str(args.get("target_urn") or "urn:kallanai:default"),
                parameters=dict(args.get("parameters") or {}),
            )
            return {"content": [{"type": "text", "text": json.dumps(sim, indent=2)}], "isError": sim["status"] == "DENIED"}

        if tool_name == "execute_action":
            res, is_err = self.gate.execute(
                organization_id=organization_id,
                action_name=str(args.get("action_name") or "unnamed_action"),
                effect_type=str(args.get("effect_type") or "READ_ONLY"),
                clearance=clearance,
                target_urn=str(args.get("target_urn") or "urn:kallanai:default"),
                parameters=dict(args.get("parameters") or {}),
            )
            return {"content": [{"type": "text", "text": json.dumps(res, indent=2)}], "isError": is_err}

        return {"content": [{"type": "text", "text": f"Error: Unknown tool '{tool_name}'."}], "isError": True}
