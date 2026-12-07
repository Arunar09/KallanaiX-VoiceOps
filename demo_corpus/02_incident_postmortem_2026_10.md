# Incident Postmortem: INC-2026-1019 — Auth Gateway Redis Pool Exhaustion
- **Incident ID:** `INC-2026-1019`
- **Date:** 2026-10-19 (Duration: 42 minutes)
- **Severity:** P1 (Customer-Facing Latency & 503 Errors)
- **Affected Service:** `api-gateway-auth` (`asia-south1b`)
- **Author:** Arunkumar P. (Principal SRE)
- **Epistemic Classification:** `FACT` (Verified Historical Evidence)
- **Related Commit:** `93e9b44` (`fix(auth-pool): add circuit-breaker fallback and idle connection reaper`)

## 1. Executive Summary
On October 19, 2026 at 14:12 IST, `api-gateway-auth` in availability zone `ap-south-1b` experienced a sudden surge in `HTTP 503 Service Unavailable` responses and `p99` latency climbing from `68ms` to `1,540ms`. Root cause analysis confirmed connection-pool exhaustion on `redis-cluster-ap-south` triggered by bursty token introspection retries from legacy batch workers.

## 2. Timeline of Events (IST)
- **14:12:** Synthetic probes detect `p99 = 610ms` on `/api/v1/auth/introspect` in `ap-south-1b`.
- **14:15:** Upstream Redis active connections hit hard cap (`maxclients = 10,000`), triggering `ERR_POOL_EXHAUSTED`.
- **14:19:** On-call engineer initially considered failing over DNS to `eu-west-1`, but aborted after verifying `POL-GW-AUTH-004` data residency restrictions.
- **14:24:** P1 incident logged (`INC-2026-1019`); `rate-limit-shed` activated for batch clients, dropping Redis connection pressure by 48%.
- **14:38:** Circuit-breaker patch (`commit 93e9b44`) deployed to `ap-south-1b` pods; idle connection reaper purged 4,120 leaked sockets.
- **14:54:** `p99` latency stabilized at `64ms`; incident resolved.

## 3. Causal Findings & Lessons Learned
1. **Primary Root Cause:** Missing `socket_timeout` and aggressive retry loops in `auth-token-validator` caused half-open TCP sockets to accumulate under transient network jitter in `ap-south-1b`.
2. **Why Cross-Region Failover Would Have Failed:** Cold cache + cross-region RTT (`145ms` Mumbai to Belgium) combined with DPDP compliance violations would have prolonged the outage and triggered a regulatory breach.
3. **Predictive Signature:** Whenever `redis_pool_wait_ms > 250ms` coincides with `ap-south-1b` TLS handshake spikes, connection exhaustion follows within 4 minutes unless `rate-limit-shed` is applied immediately.
