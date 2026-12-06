id: INC-2026-1019
classification: Internal

# October Postmortem — Redis Connection Pool Exhaustion

Incident `INC-2026-1019` on `api-gateway-auth` in `asia-south1b` was triggered by bursty token introspection retries from `sync-worker-legacy`, exhausting the Redis connection pool (10,000 limit). Relieved by applying `rate-limit-shed` and enforcing strict socket timeouts on `sync-worker-legacy`.
