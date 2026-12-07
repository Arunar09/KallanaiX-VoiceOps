# KallanaiX VoiceOps — Governed Gemini Live + MCP & Google Meet Bridge

> **Repository Disclaimer (Public VoiceOps Sister Repo):**  
> This repository is a **public sister/edge repository** of **KallanaiX (`KIP`)** dedicated exclusively to the **VoiceOps surface** (the Gemini Multimodal Live WebSocket relay, Streamable HTTP MCP bridge, voice security guardrails, and Google Meet MV3 Chrome Extension).  
> The core **KallanaiX Platform** (`GEIP` epistemic verification, `MEMEX` organizational memory graph, `DIE/SPU` ingestion engine, full enterprise `KX Gate` / `StructraX` control plane, and Web Console) resides in the private `KIP` repository and is represented here by the lightweight adapter in [`voiceops_server/knowledge_adapter.py`](voiceops_server/knowledge_adapter.py).

KallanaiX VoiceOps connects **Gemini Multimodal Live (`gemini-3.8-live`)** to a governed **MCP (Model Context Protocol)** server with deterministic pre-execution policy enforcement, **lowest-common-denominator room clearance clamping**, **pre-egress DLP redaction**, **Ed25519 cryptographic receipts**, and **zero-audio session audit logs** (`raw_audio_bytes: 0`).

---

## 3-Tier Zero-Friction Evaluation Funnel

### Tier 1 — Live Web Control Plane (Zero Install, ~60 Seconds)
Judges on locked-down browsers can evaluate the live deployment directly in Chrome without installing any extension:
1. Open the hosted KallanaiX Web Console (`https://kallanaix-kip-182241948207.asia-south1.run.app`) and sign in with the reviewer account.
2. Navigate to **Workbench → VoiceOps** to test the live `gemini-3.8-live` WebSocket relay (`/api/v1/mcp/voice-live`), `KX Gate` (`ALLOW` vs. `DENY`), `Guest: ON` clearance clamping, and `Ed25519` receipt verification.

### Tier 2 — Optional Google Meet MV3 Extension (~2 Minutes)

> **Prototype Demo Note:** This unpacked MV3 extension is a prototype bridge for the Meet demo. In production, native server-side integrations with meeting platforms (Google Meet Media API, Zoom, Microsoft Teams) connect directly to the same MCP governance plane (`/api/v1/mcp` & `/api/v1/mcp/voice-live`) seamlessly — with zero extension sideloading or single-PC audio contention.
1. Open `chrome://extensions` → enable **Developer mode** → click **Load unpacked** → select `extensions/meet-voiceops`.
2. Join a `https://meet.google.com/*` call in the same Chrome profile.
3. **Important Audio Setup Rules (Single-PC vs. Multi-Device):**
   - **Why Mobile → PC works cleanest:** On a single PC, Google Meet's WebRTC stack and the extension's `getUserMedia` + `tabCapture` can contend for the same microphone and create playback echo. When another participant speaks from mobile (or a second device), their audio arrives cleanly as an isolated remote stream in **Tab Audio**.
   - **Recommended modes:**
     - **Real call with remote/mobile participants:** Keep **`Tab: ON` + `Mic: OFF`** on the bridge PC.
     - **Solo local-mic test in Meet:** Use **headphones** with **`Mic: ON` + `Tab: OFF`** (or mute Meet's mic).

### Tier 3 — Local Standalone Server & Pytest Suite (~30 Seconds)

```bash
pip install -r requirements.txt
pytest -q
```

Run the standalone FastAPI + MCP server locally:

```bash
export GEMINI_API_KEY="your-gemini-api-key"
uvicorn voiceops_server.app:app --host 127.0.0.1 --port 8010
```

Test the Streamable HTTP MCP endpoint (`POST /api/v1/mcp`):

```bash
curl -s http://127.0.0.1:8010/api/v1/mcp \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"query_governed_knowledge","arguments":{"query":"INC-2026-1019","clearance":"Internal"}}}'
```

---

## Security & Governance Architecture
- **Clearance Clamping (`voiceops_server/guardrails.py`):** `compute_effective_room_clearance` clamps the room to the lowest clearance participant and forces `Public` whenever `external_guest=true`.
- **Pre-Egress DLP:** `redact_sensitive_egress` scrubs API keys, AWS keys, JWTs, emails, and phone numbers before any data leaves to Gemini Live or MCP responses.
- **Deterministic Policy Gate (`voiceops_server/knowledge_adapter.py`):** Evaluates `DESTRUCTIVE` / policy-violating actions deterministically (`DENIED` + signed receipt), dispatches `create_p1_incident` when configured (`GITHUB_INCIDENT_REPO` + `GITHUB_TOKEN` or webhook), and fails honestly with `INTEGRATION_MISSING` when an external bridge is unconfigured.
- **Zero-Audio Compliance:** `VoiceSessionAuditStore` records only session metadata (`raw_audio_bytes: 0`, `raw_transcript_chars: 0`).

---

## Repository Knowledge Folders
- **`sample_knowledge/` (4 Markdown files):** Lightweight runtime fixtures loaded directly by [`voiceops_server/knowledge_adapter.py`](voiceops_server/knowledge_adapter.py) when running the standalone MCP server and `pytest` suite locally without KIP Core (includes `00_public_sre_overview.md` for `Public` clearance clamping).
- **`demo_corpus/` (6 multi-format files):** Raw Warroom ingestion corpus (`.md`, `.yaml`, `.log`, `.kxp.json`) provided for manual multi-format upload/ingestion testing in the KallanaiX Web Console (`KIP`); not read directly by `knowledge_adapter.py`.
