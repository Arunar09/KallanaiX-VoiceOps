"""
Tool definitions and schemas for the KallanaiX MCP Server.
"""
from __future__ import annotations

from typing import Any

MCP_TOOLS: list[dict[str, Any]] = [
    {
        "name": "query_governed_knowledge",
        "description": (
            "Query the verified organizational knowledge substrate. "
            "Returns canonical propositions, cited evidence locators, and deterministic resolution where applicable."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {
                    "type": "string",
                    "description": "The natural language question, policy query, or technical lookup.",
                },
                "clearance": {
                    "type": "string",
                    "enum": ["Public", "Internal", "Confidential", "Restricted", "Secret"],
                    "default": "Internal",
                    "description": "Caller security clearance level according to SEC-ARCH-2026-V1.",
                },
                "organization_id": {
                    "type": "string",
                    "default": "default",
                    "description": "Target organizational tenant / organization ID.",
                },
            },
            "required": ["query"],
        },
    },
    {
        "name": "get_evidence_provenance",
        "description": (
            "Retrieve exact cryptographic evidence citations, source locators, "
            "and SHA-256 statement hashes for a specific Knowledge Object or Claim ID."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "claim_id": {
                    "type": "string",
                    "description": "The Knowledge Object or Claim identifier.",
                },
                "organization_id": {
                    "type": "string",
                    "default": "default",
                    "description": "Target organizational tenant / organization ID.",
                },
            },
            "required": ["claim_id"],
        },
    },
    {
        "name": "evaluate_policy",
        "description": (
            "Evaluate an engineering action, deployment proposal, or architectural decision "
            "against active corporate policies, security mandates, and regulatory rules."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "action_description": {
                    "type": "string",
                    "description": "Detailed description of the proposed action or architecture choice.",
                },
                "clearance": {
                    "type": "string",
                    "enum": ["Public", "Internal", "Confidential", "Restricted", "Secret"],
                    "default": "Internal",
                    "description": "Caller security clearance level.",
                },
                "organization_id": {
                    "type": "string",
                    "default": "default",
                    "description": "Target organizational tenant / organization ID.",
                },
            },
            "required": ["action_description"],
        },
    },
    {
        "name": "simulate_action",
        "description": (
            "Simulate a Declarative Policy Action (DPA) without applying mutable side effects. "
            "Validates caller clearance, knowledge preconditions, and blast-radius thresholds."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "action_name": {
                    "type": "string",
                    "description": "Name or identifier of the action.",
                },
                "effect_type": {
                    "type": "string",
                    "enum": ["READ_ONLY", "MUTABLE_SAFE", "DESTRUCTIVE", "SECURITY_CRITICAL", "CROSS_BOUNDARY"],
                    "description": "Classification tier of action side-effects.",
                },
                "target_urn": {
                    "type": "string",
                    "description": "Target system or resource URN.",
                },
                "parameters": {
                    "type": "object",
                    "description": "Action parameter payload.",
                },
                "organization_id": {
                    "type": "string",
                    "default": "default",
                    "description": "Target organizational tenant / organization ID.",
                },
                "clearance": {
                    "type": "string",
                    "enum": ["Public", "Internal", "Confidential", "Restricted", "Secret"],
                    "default": "Internal",
                    "description": "Caller security clearance level.",
                },
            },
            "required": ["action_name", "effect_type", "target_urn", "parameters"],
        },
    },
    {
        "name": "execute_action",
        "description": (
            "Execute an authorized Declarative Policy Action (DPA) through the KX Gate. "
            "Enforces clearance, preconditions, quorum/ratification signatures, postconditions, and audit logging."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "action_name": {
                    "type": "string",
                    "description": "Name or identifier of the action.",
                },
                "effect_type": {
                    "type": "string",
                    "enum": ["READ_ONLY", "MUTABLE_SAFE", "DESTRUCTIVE", "SECURITY_CRITICAL", "CROSS_BOUNDARY"],
                    "description": "Classification tier of action side-effects.",
                },
                "target_urn": {
                    "type": "string",
                    "description": "Target system or resource URN.",
                },
                "parameters": {
                    "type": "object",
                    "description": "Action parameter payload.",
                },
                "ratification_token": {
                    "type": "string",
                    "description": "Cryptographic approval signature from human approver.",
                },
                "organization_id": {
                    "type": "string",
                    "default": "default",
                    "description": "Target organizational tenant / organization ID.",
                },
                "clearance": {
                    "type": "string",
                    "enum": ["Public", "Internal", "Confidential", "Restricted", "Secret"],
                    "default": "Internal",
                    "description": "Caller security clearance level.",
                },
            },
            "required": ["action_name", "effect_type", "target_urn", "parameters"],
        },
    },
]

