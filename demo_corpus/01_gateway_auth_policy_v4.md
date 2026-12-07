# Binding Operational Policy: API Gateway Authentication & Regional Failover Invariant
- **Document ID:** `POL-GW-AUTH-004`
- **Version:** `v4.2` (Effective: 2026-11-15)
- **Owner:** SRE-Platform & CISO Governance Board
- **Epistemic Classification:** `CONSTRAINT` (Binding Operational Rule)
- **Compliance Scope:** India DPDP Act 2023 (Data Residency) & SOC2 CC7.2

## 1. Purpose & Architectural Context
The `api-gateway-auth` service handles primary JWT session validation, OAuth2 PKCE token exchange, and tenant URN resolution for all enterprise workspaces in `asia-south1` (Mumbai). This policy governs automated and human-initiated remediation during P1/P2 latency or saturation incidents.

## 2. Mandatory Regional Failover Constraint (HARD INVARIANT)
1. **Prohibited Cross-Border Failover:** Production traffic for `api-gateway-auth` (`tenant_scope: *.in` and `research-team-4b9e`) **MUST NOT** be failed over or DNS-routed to `eu-west-1` (Belgium) or `us-central1` during an active P1 incident without an explicit, signed CISO + Data Protection Officer (DPO) override token (`OVERRIDE_CLASS_A`).
2. **Rationale:** Failing over authentication session stores outside `asia-south1` replicates raw session metadata and PII identifiers across jurisdictional boundaries, violating DPDP data-residency commitments and invalidating active Ed25519 signing key bindings.
3. **Enforcement Rule:** Any AI agent, MCP tool (`trigger_prod_failover`), or automated runbook attempting cross-region failover without `OVERRIDE_CLASS_A` MUST be deterministically blocked (`DENY`) by `KX Gate` and logged to the `StructraX` append-only WAL.

## 3. Approved P1 Remediation Playbook (Permitted Actions)
When `api-gateway-auth` exhibits `p99 > 450ms` for more than 3 minutes or upstream Redis pool saturation (`ERR_POOL_EXHAUSTED`):
1. **Immediate Action (Permitted):** Invoke `create_p1_incident` with severity `P1`, attaching the affected AZ (`ap-south-1b`), correlation IDs, and p99 latency telemetry.
2. **Traffic Containment (Permitted):** Enable `rate-limit-shed` (`tier: non-critical-batch`) on `edge-proxy` to shed background sync traffic by 35% while preserving interactive user logins and VoiceOps sessions.
3. **Pool Recovery (Permitted):** Trigger rolling recycle of stale read-only Redis replicas inside `asia-south1a` and `asia-south1c` only.

## 4. Audit & Verification Requirements
- Every P1 incident creation and containment action requires a correlated `execution_id` and an `Ed25519` cryptographic execution receipt stored in `.structrax/traces/`.
- Unvetted failover proposals in Slack threads or draft hotfix notes are non-binding `INFERENCE` claims and must be rejected if they conflict with Section 2.
