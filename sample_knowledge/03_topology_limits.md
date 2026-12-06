id: TOPO-AP-SOUTH-01
classification: Confidential

# Edge Proxy Topology & Connection Limits

Cluster `api-south` has a hard ceiling of 10,000 Redis connections (`9,410` warning threshold). Service `edge-proxy` supports `rate-limit-shed` up to a maximum of 40% non-critical batch traffic across `asia-south1a` and `asia-south1c`, with P99 latency warning threshold at `450 ms`.
