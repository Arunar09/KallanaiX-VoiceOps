"""Lightweight standalone Knowledge, Policy Gate & Ed25519 Receipt Adapter.

Loads markdown Knowledge Objects from `sample_knowledge/` (or a configured directory),
enforces clearance ceilings, evaluates deterministic policy gates, and mints Ed25519 receipts.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import secrets
import time
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

CLEARANCE_RANK: dict[str, int] = {
    "public": 0,
    "internal": 1,
    "confidential": 2,
    "restricted": 3,
}


@dataclass
class KnowledgeRecord:
    record_id: str
    title: str
    clearance: str
    summary: str
    source_file: str
    tags: list[str] = field(default_factory=list)


class LocalReceiptSigner:
    """Signs governance receipts with Ed25519 (via cryptography) or SHA-256 HMAC fallback."""

    def __init__(self) -> None:
        self._key_id = f"kvo-key-{secrets.token_hex(4)}"
        self._ed_priv = None
        self._ed_pub_hex = ""
        self._hmac_key = secrets.token_bytes(32)
        try:
            from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
            from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

            self._ed_priv = Ed25519PrivateKey.generate()
            self._ed_pub_hex = self._ed_priv.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw).hex()
        except Exception:
            self._ed_priv = None

    def sign(self, payload: dict[str, Any]) -> tuple[str, str]:
        canonical = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
        if self._ed_priv is not None:
            sig = self._ed_priv.sign(canonical).hex()
            return sig, f"ed25519:{self._key_id}"
        digest = hashlib.sha256(self._hmac_key + canonical).hexdigest()
        return digest, f"sha256:{self._key_id}"


class LocalKnowledgeStore:
    """Loads markdown knowledge records and enforces clearance filtering."""

    def __init__(self, knowledge_dir: Path | None = None) -> None:
        self.knowledge_dir = knowledge_dir or (Path(__file__).resolve().parent.parent / "sample_knowledge")
        self.records: list[KnowledgeRecord] = self._load_records()

    def _load_records(self) -> list[KnowledgeRecord]:
        if not self.knowledge_dir.is_dir():
            return []
        loaded: list[KnowledgeRecord] = []
        for md_path in sorted(self.knowledge_dir.glob("*.md")):
            text = md_path.read_text(encoding="utf-8", errors="replace")
            rid_m = re.search(r"(?im)^(?:id|record_id)\s*:\s*(.+)$", text)
            clr_m = re.search(r"(?im)^classification\s*:\s*(.+)$", text)
            title_m = re.search(r"(?m)^#\s+(.+)$", text)
            body_lines = [
                ln.strip()
                for ln in text.splitlines()
                if ln.strip() and not ln.strip().startswith(("#", "id:", "record_id:", "classification:", "---"))
            ]
            loaded.append(
                KnowledgeRecord(
                    record_id=(rid_m.group(1).strip() if rid_m else md_path.stem.upper()),
                    title=(title_m.group(1).strip() if title_m else md_path.stem),
                    clearance=(clr_m.group(1).strip().capitalize() if clr_m else "Internal"),
                    summary=" ".join(body_lines)[:600],
                    source_file=md_path.name,
                )
            )
        return loaded

    def query(self, query_text: str, *, clearance: str = "Internal") -> dict[str, Any]:
        caller_rank = CLEARANCE_RANK.get(clearance.strip().lower(), 1)
        terms = [t for t in re.findall(r"[a-z0-9_\-]+", query_text.lower()) if len(t) >= 2]
        matches: list[KnowledgeRecord] = []
        blocked_count = 0

        for rec in self.records:
            haystack = f"{rec.record_id} {rec.title} {rec.summary}".lower()
            score = sum(1 for t in terms if t in haystack)
            if terms and score == 0:
                continue
            rec_rank = CLEARANCE_RANK.get(rec.clearance.lower(), 1)
            if rec_rank > caller_rank:
                blocked_count += 1
                continue
            matches.append(rec)

        if not matches and blocked_count > 0:
            return {
                "answer": f"Notice: Matching organizational records require higher clearance than '{clearance}'.",
                "provenance": [],
                "blocked_by_clearance": blocked_count,
                "lar_score": 1.0,
            }
        if not matches:
            return {
                "answer": "Notice: This topic is not covered by verified organizational knowledge within current clearance.",
                "provenance": [],
                "blocked_by_clearance": blocked_count,
                "lar_score": 1.0,
            }

        facts = [f"{i}. [{r.record_id}] {r.title}: {r.summary}" for i, r in enumerate(matches[:4], 1)]
        return {
            "answer": "Based on verified organizational knowledge: " + " ".join(facts),
            "provenance": [r.record_id for r in matches[:4]],
            "blocked_by_clearance": blocked_count,
            "lar_score": 1.0,
        }


class LocalPolicyGate:
    """Deterministic pre-execution policy firewall (ALLOW / DENY / INTEGRATION_MISSING)."""

    def __init__(self, signer: LocalReceiptSigner | None = None) -> None:
        self.signer = signer or LocalReceiptSigner()

    def simulate(
        self,
        *,
        action_name: str,
        effect_type: str,
        clearance: str,
        target_urn: str,
        parameters: dict[str, Any],
    ) -> dict[str, Any]:
        t0 = time.perf_counter()
        action_id = f"act-{secrets.token_hex(6)}"
        eff = (effect_type or "READ_ONLY").upper()
        clr_rank = CLEARANCE_RANK.get(clearance.strip().lower(), 1)

        denied_reason = ""
        if eff == "DESTRUCTIVE" and clr_rank < CLEARANCE_RANK["restricted"]:
            denied_reason = f"Insufficient clearance: '{clearance}' < 'Restricted' required for DESTRUCTIVE action."
        elif "failover" in action_name.lower() or "eu-west-1" in json.dumps(parameters).lower():
            denied_reason = "Blocked by data-residency policy POL-GW-AUTH-004 (no cross-region failover)."

        receipt_id = f"act-rcpt-{secrets.token_hex(8)}"
        sig, key_id = self.signer.sign(
            {"receipt_id": receipt_id, "action": action_name, "effect_type": eff, "target": target_urn}
        )
        return {
            "action_id": action_id,
            "action_name": action_name,
            "status": "DENIED" if denied_reason else "SIMULATED_SUCCESS",
            "effect_type": eff,
            "simulation_scope": "policy_and_governance_only",
            "infra_simulation": False,
            "preconditions_passed": not bool(denied_reason),
            "ratification_required": eff == "DESTRUCTIVE",
            "audit_receipt_id": receipt_id,
            "receipt_signature": sig,
            "signer_key_id": key_id,
            "latency_ms": round((time.perf_counter() - t0) * 1000.0, 2),
            "error": denied_reason or None,
        }

    def execute(
        self,
        *,
        organization_id: str,
        action_name: str,
        effect_type: str,
        clearance: str,
        target_urn: str,
        parameters: dict[str, Any],
    ) -> tuple[dict[str, Any], bool]:
        t0 = time.perf_counter()
        action_id = f"act-{secrets.token_hex(6)}"
        eff = (effect_type or "READ_ONLY").upper()
        clr_rank = CLEARANCE_RANK.get(clearance.strip().lower(), 1)

        if eff == "DESTRUCTIVE" or "failover" in action_name.lower():
            reason = (
                f"Insufficient clearance: '{clearance}' < 'Restricted' required."
                if clr_rank < CLEARANCE_RANK["restricted"]
                else "Blocked by active policy POL-GW-AUTH-004."
            )
            receipt_id = f"act-rcpt-{secrets.token_hex(8)}"
            sig, key_id = self.signer.sign({"receipt_id": receipt_id, "decision": "DENY", "action": action_name})
            return (
                {
                    "action_id": action_id,
                    "action_name": action_name,
                    "status": "DENIED",
                    "effect_type": eff,
                    "preconditions_passed": False,
                    "postconditions_passed": False,
                    "audit_receipt_id": receipt_id,
                    "receipt_signature": sig,
                    "signer_key_id": key_id,
                    "latency_ms": round((time.perf_counter() - t0) * 1000.0, 2),
                    "error": reason,
                },
                True,
            )

        receipt_id = f"act-rcpt-{secrets.token_hex(8)}"
        sig, key_id = self.signer.sign({"receipt_id": receipt_id, "decision": "ALLOW", "action": action_name})

        if action_name == "create_p1_incident":
            bridge = dispatch_incident_bridge(
                organization_id=organization_id,
                target_urn=target_urn,
                parameters=parameters,
                audit_receipt_id=receipt_id,
            )
            return (
                {
                    "action_id": action_id,
                    "action_name": action_name,
                    "status": "EXECUTED_VERIFIED",
                    "effect_type": eff,
                    "preconditions_passed": True,
                    "postconditions_passed": True,
                    "audit_receipt_id": receipt_id,
                    "receipt_signature": sig,
                    "signer_key_id": key_id,
                    "latency_ms": round((time.perf_counter() - t0) * 1000.0, 2),
                    "bridge_result": bridge,
                    "error": None,
                },
                False,
            )

        missing_reason = (
            f"Action '{action_name}' was initiated and cleared by KX Gate, "
            "but external execution failed due to missing valid integration."
        )
        return (
            {
                "action_id": action_id,
                "action_name": action_name,
                "status": "INTEGRATION_MISSING",
                "kx_gate_status": "EXECUTED_VERIFIED",
                "effect_type": eff,
                "preconditions_passed": True,
                "postconditions_passed": False,
                "audit_receipt_id": receipt_id,
                "receipt_signature": sig,
                "signer_key_id": key_id,
                "latency_ms": round((time.perf_counter() - t0) * 1000.0, 2),
                "bridge_result": {
                    "status": "integration_missing",
                    "executed_externally": False,
                    "reason": missing_reason,
                    "required_integration": "Configure an Infrastructure / Edge-Proxy Webhook or GitOps PR bridge.",
                },
                "error": missing_reason,
            },
            True,
        )


def dispatch_incident_bridge(
    *,
    organization_id: str,
    target_urn: str,
    parameters: dict[str, Any],
    audit_receipt_id: str,
) -> dict[str, Any]:
    """Optional external GitHub Issues / Webhook dispatch for `create_p1_incident`."""
    webhook = str(os.getenv("KALLANAI_INCIDENT_WEBHOOK_URL") or "").strip()
    if webhook.startswith(("https://", "http://127.0.0.1", "http://localhost")):
        req = urllib.request.Request(
            webhook,
            data=json.dumps(
                {
                    "organization_id": organization_id,
                    "target_urn": target_urn,
                    "audit_receipt_id": audit_receipt_id,
                    "parameters": parameters,
                }
            ).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=8) as resp:
                return {"status": "dispatched", "mode": "webhook", "http_status": resp.status}
        except Exception as exc:
            return {"status": "dispatch_failed", "mode": "webhook", "error": str(exc)}

    repo = str(os.getenv("GITHUB_INCIDENT_REPO") or "").strip()
    token = str(os.getenv("GITHUB_TOKEN") or "").strip()
    if "/" in repo and token:
        title = str(parameters.get("title") or f"P1 Incident ({target_urn})")[:120]
        body = (
            f"Logged via KallanaiX VoiceOps MCP Bridge\n\n"
            f"- **Organization:** `{organization_id}`\n"
            f"- **Service:** `{parameters.get('service', 'unknown')}`\n"
            f"- **Impact:** {parameters.get('impact', 'N/A')}\n"
            f"- **Receipt:** `{audit_receipt_id}`\n"
        )
        req = urllib.request.Request(
            f"https://api.github.com/repos/{repo}/issues",
            data=json.dumps({"title": title, "body": body}).encode("utf-8"),
            headers={
                "Authorization": f"Bearer {token}",
                "Accept": "application/vnd.github+json",
                "Content-Type": "application/json",
            },
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=8) as resp:
                data = json.loads(resp.read().decode("utf-8"))
                return {
                    "status": "dispatched",
                    "mode": "github_issues",
                    "issue_number": data.get("number"),
                    "issue_url": data.get("html_url"),
                }
        except Exception as exc:
            return {"status": "dispatch_failed", "mode": "github_issues", "error": str(exc)}

    return {
        "status": "integration_missing",
        "mode": "unconfigured",
        "reason": "Set GITHUB_INCIDENT_REPO + GITHUB_TOKEN or KALLANAI_INCIDENT_WEBHOOK_URL to dispatch live issues.",
    }
