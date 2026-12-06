id: POL-GW-AUTH-004
classification: Internal

# Gateway Auth Failover & Data Residency Policy

Production traffic for `api-gateway-auth` with `tenant_scope: *.in` must NOT be failed over or DNS-routed to `eu-west-1` or `us-central1` during a P1 incident. Cross-region failover requires `Restricted` clearance and dual-signed CISO + DPO authorization.
