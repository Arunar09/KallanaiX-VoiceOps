# KallanaiX VoiceOps — Google Meet Chrome Extension (MV3)

Auto-activates on `https://meet.google.com/*` to connect live Google Meet discussions to KIP's `WS /api/v1/mcp/voice-live` and `POST /api/v1/mcp`.

## Load in Chrome (30 Seconds)
1. Sign in to KIP in Chrome (`https://kallanaix-kip-182241948207.asia-south1.run.app`) so your `kip_session` cookie is active.
2. Open `chrome://extensions` $\rightarrow$ enable **Developer mode** $\rightarrow$ click **Load unpacked** $\rightarrow$ select `E:\AWS\AI\Projects\Cursor\KIP\extensions\meet-voiceops`.
3. Open or join any `https://meet.google.com/*` call: the **KallanaiX Meet MCP Bridge** panel appears automatically in the top-right corner.
4. Turn on Google Meet **Captions (CC)** and click **Connect VoiceOps** (or type any claim/question into **Ask** to query MCP directly and copy grounded KO citations + links into Meet chat).
