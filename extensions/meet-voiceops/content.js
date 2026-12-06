(() => {
  if (document.getElementById("kx-meet-root")) return;

  const DEFAULTS = {
    kipUrl: "https://kallanaix-kip-182241948207.asia-south1.run.app",
    orgId: "research-team-4b9e",
    clearance: "Internal",
    externalGuest: false,
    meetingMode: "observer",
    agentName: "KallanaiX",
  };

  let state = { ...DEFAULTS };
  let wsPort = null;
  let connected = false;
  let captionsEnabled = true;
  let voiceAudioEnabled = false;
  let micEnabled = false;
  let micStream = null;
  let micCtx = null;
  let micWorklet = null;
  let lastCaptionHash = "";
  let lastSentPrefix = "";
  let pendingCaption = "";
  let flushTimer = null;
  let collapsed = false;
  let activeTab = "feed"; // "feed" | "logs"
  let liveInTranscript = "";
  let liveOutTranscript = "";
  const transcriptBuffer = new Map();
  const pendingCardUpdates = new Map();
  let rafScheduled = false;

  const TURN_IDLE = "IDLE";
  const TURN_USER_SPEAKING = "USER_SPEAKING";
  const TURN_AGENT_SPEAKING = "AGENT_SPEAKING";
  let turnState = TURN_IDLE;
  let turnSeq = 0;

  const bridgeLogs = [];
  const feedCards = [];

  const root = document.createElement("div");
  root.id = "kx-meet-root";
  document.body.appendChild(root);

  function addLog(level, msg) {
    const ts = new Date().toLocaleTimeString();
    bridgeLogs.unshift({ ts, level, msg: String(msg) });
    if (bridgeLogs.length > 80) bridgeLogs.pop();
    if (activeTab === "logs") renderLogsList();
  }

  function renderLogsList() {
    const box = document.getElementById("kx-m-logs-list");
    if (!box) return;
    box.innerHTML = bridgeLogs.length
      ? bridgeLogs
          .map(
            (l) =>
              `<div class="kx-m-logline"><span style="color:#5cc8b2">[${escapeHtml(l.ts)}]</span> <strong>${escapeHtml(l.level)}</strong> ${escapeHtml(l.msg)}</div>`
          )
          .join("")
      : `<div class="kx-m-card">No bridge logs yet.</div>`;
  }

  function mcpCall(path, method = "GET", body = null) {
    return new Promise((resolve) => {
      if (typeof chrome === "undefined" || !chrome.runtime?.sendMessage) {
        resolve({ ok: false, status: 0, error: "Extension reloaded — refresh this Google Meet tab." });
        return;
      }
      try {
        chrome.runtime.sendMessage(
          { type: "KIP_MCP_FETCH", baseUrl: state.kipUrl, path, method, body },
          (resp) => resolve(resp || { ok: false, status: 0, error: "No response from extension worker" })
        );
      } catch (e) {
        resolve({ ok: false, status: 0, error: "Extension reloaded — refresh this Google Meet tab." });
      }
    });
  }

  function renderFeedList() {
    const feed = document.getElementById("kx-m-feed");
    if (!feed) return;
    feed.innerHTML = "";
    if (connected && !voiceAudioEnabled && !micEnabled && !captionsEnabled) {
      const tip = document.createElement("div");
      tip.className = "kx-m-card alert";
      tip.innerHTML = `<div class="kx-m-meta">Audio Setup</div>Click the <strong>K</strong> extension icon in Chrome's top-right toolbar once to enable live Meet Tab Audio.`;
      feed.appendChild(tip);
    }
    if (!feedCards.length) {
      const intro = document.createElement("div");
      intro.className = "kx-m-card";
      intro.innerHTML = connected
        ? `Steward active — monitoring context &amp; policy constraints.`
        : `Steward standby — click <strong>Connect VoiceOps</strong> to monitor context &amp; policy constraints.`;
      feed.appendChild(intro);
      return;
    }
    for (const item of feedCards) {
      const card = document.createElement("div");
      card.className = `kx-m-card${item.tone ? ` ${item.tone}` : item.alert ? " alert" : ""}`;
      card.innerHTML = `<div class="kx-m-meta">${item.title}</div><div>${item.htmlBody}</div>`;
      if (item.copyText || item.grantFloor) {
        const row = document.createElement("div");
        row.style.cssText = "display:flex;gap:6px;margin-top:6px;flex-wrap:wrap";
        if (item.grantFloor) {
          const gbtn = document.createElement("button");
          gbtn.className = "kx-m-btn primary";
          gbtn.textContent = "Grant Floor";
          gbtn.onclick = () => {
            if (connected && wsPort) {
              wsPort.postMessage({ type: "ws_send", data: JSON.stringify({ type: "grant_floor" }) });
              addLog("FLOOR", "Granted speaking floor to KallanaiX.");
              gbtn.textContent = "Floor Granted";
              gbtn.disabled = true;
            }
          };
          row.appendChild(gbtn);
        }
        if (item.copyText) {
          const btn = document.createElement("button");
          btn.className = "kx-m-btn";
          btn.textContent = "Copy for Meet Chat";
          btn.onclick = () => {
            navigator.clipboard?.writeText(item.copyText);
            btn.textContent = "Copied!";
            setTimeout(() => (btn.textContent = "Copy for Meet Chat"), 1500);
          };
          row.appendChild(btn);
        }
        card.appendChild(row);
      }
      feed.appendChild(card);
    }
  }

  function clearPermissionCards() {
    for (let i = feedCards.length - 1; i >= 0; i--) {
      if (feedCards[i].title === "Voice Audio Permission" || feedCards[i].title === "Voice Audio") {
        feedCards.splice(i, 1);
      }
    }
  }

  function appendCard(title, htmlBody, opts = {}) {
    feedCards.unshift({ title, htmlBody, alert: !!opts.alert, tone: opts.tone || "", copyText: opts.copyText || "", grantFloor: !!opts.grantFloor, liveKey: opts.liveKey || "" });
    if (feedCards.length > 50) feedCards.pop();
    if (activeTab === "feed") renderFeedList();
  }

  function upsertLiveCard(liveKey, title, text, opts = {}) {
    const htmlBody = escapeHtml(text);
    const idx = feedCards.findIndex((c) => c.liveKey === liveKey);
    if (idx !== -1) {
      feedCards[idx].htmlBody = htmlBody;
      if (opts.copyText !== undefined) feedCards[idx].copyText = opts.copyText;
      if (activeTab === "feed") renderFeedList();
      return;
    }
    appendCard(title, htmlBody, { ...opts, liveKey });
  }

  function sealLiveCard(liveKey) {
    const idx = feedCards.findIndex((c) => c.liveKey === liveKey);
    if (idx !== -1) feedCards[idx].liveKey = "";
  }

  function appendTranscriptChunk(current, chunk) {
    if (!chunk) return current;
    const next = String(chunk);
    let combined = current && !/\s$/.test(current) && !/^[\s.,!?;:—–\-]/.test(next)
      ? `${current.trimEnd()} ${next.trimStart()}`
      : `${current}${next}`;
    combined = combined.replace(/\.\s+([a-z])/g, " $1");
    return combined;
  }

  function coalesceTranscript(turnKey, chunk) {
    const prev = transcriptBuffer.get(turnKey) || "";
    const merged = appendTranscriptChunk(prev, chunk);
    transcriptBuffer.set(turnKey, merged);
    return merged;
  }

  function scheduleLiveCardUpdate(liveKey, title, text, opts = {}) {
    pendingCardUpdates.set(liveKey, { title, text, opts });
    if (rafScheduled) return;
    rafScheduled = true;
    requestAnimationFrame(() => {
      rafScheduled = false;
      for (const [k, item] of pendingCardUpdates.entries()) {
        upsertLiveCard(k, item.title, item.text, item.opts);
      }
      pendingCardUpdates.clear();
    });
  }

  function resetTurnController() {
    turnState = TURN_IDLE;
  }

  function escapeHtml(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }

  async function queryMcpDirectly(queryText) {
    if (!queryText.trim()) return;
    const meetCode = (location.pathname || "").replace(/^\/+/, "").split("/")[0] || "meet";
    addLog("MCP", `query_governed_knowledge org=${state.orgId} meet=${meetCode} q="${queryText.slice(0, 80)}"`);
    appendCard(`MCP Query (${escapeHtml(meetCode)})`, escapeHtml(queryText));
    const resp = await mcpCall("/api/v1/mcp", "POST", {
      jsonrpc: "2.0",
      id: `meet-${meetCode}-${Math.floor(Math.random() * 1e6)}`,
      method: "tools/call",
      params: {
        name: "query_governed_knowledge",
        arguments: {
          query: queryText,
          organization_id: state.orgId,
          clearance: state.externalGuest ? "Public" : state.clearance,
          external_guest: state.externalGuest,
        },
      },
    });
    if (!resp.ok) {
      addLog("ERR", `MCP HTTP ${resp.status}: ${resp.error || JSON.stringify(resp.data)}`);
      appendCard("MCP Error", `HTTP ${resp.status}: ${escapeHtml(resp.error || JSON.stringify(resp.data))}`, { alert: true });
      return;
    }
    addLog("OK", `MCP HTTP ${resp.status} received`);
    const content = resp.data?.result?.content?.[0]?.text || JSON.stringify(resp.data?.result || resp.data);
    let parsed = null;
    try { parsed = JSON.parse(content); } catch {}
    const items = parsed?.results || parsed?.items || [];
    if (Array.isArray(items) && items.length > 0) {
      const lines = items.slice(0, 3).map((it) => {
        const koId = it.knowledge_object_id || it.id || "";
        const title = it.title || koId || "Knowledge Object";
        const stmt = (it.normalized_statement || it.summary || it.statement || "").slice(0, 180);
        const link = `${state.kipUrl.replace(/\/+$/, "")}/v2?org=${encodeURIComponent(state.orgId)}&ko=${encodeURIComponent(koId)}`;
        return `<div><strong>${escapeHtml(title)}</strong><br/><span>${escapeHtml(stmt)}</span><br/><a href="${link}" target="_blank" rel="noopener">Open in KIP (${escapeHtml(koId)})</a></div>`;
      });
      const copyText = items.slice(0, 2).map((it) => {
        const koId = it.knowledge_object_id || it.id || "";
        const link = `${state.kipUrl.replace(/\/+$/, "")}/v2?org=${encodeURIComponent(state.orgId)}&ko=${encodeURIComponent(koId)}`;
        return `[KallanaiX KO: ${it.title || koId}] ${(it.normalized_statement || it.summary || "").slice(0, 160)} (${link})`;
      }).join("\n");
      appendCard(`KallanaiX Evidence (${items.length})`, lines.join("<hr style='border-color:#1c3038;margin:6px 0'/>"), { copyText });
    } else if (parsed?.answer) {
      const tier = parsed.tier_executed ? ` · ${escapeHtml(parsed.tier_executed)}` : "";
      const offlineHint = !connected
        ? `<div style="margin-top:4px;font-size:10.5px;opacity:0.7">(VoiceOps Live is disconnected — queried MCP HTTP directly. Click <strong>Connect VoiceOps</strong> for Gemini Live.)</div>`
        : "";
      appendCard(`KallanaiX Answer${tier}`, `${escapeHtml(parsed.answer)}${offlineHint}`, { copyText: parsed.answer });
    } else {
      appendCard("MCP Response", escapeHtml(String(content).slice(0, 500)));
    }
  }

  function ensureWsPort() {
    if (wsPort) return wsPort;
    if (typeof chrome === "undefined" || !chrome.runtime?.connect) {
      appendCard("Refresh Meet Tab", "Extension was reloaded — refresh this Google Meet tab once.", { alert: true });
      return null;
    }
    wsPort = chrome.runtime.connect({ name: "kip-voice-ws" });
    wsPort.onMessage.addListener((ev) => {
      if (ev.type === "ws_open") {
        connected = true;
        lastConnectAt = Date.now();
        const clr = state.externalGuest ? "Public" : state.clearance;
        addLog("WS", `Connected via extension worker (org=${state.orgId}, clearance=${clr})`);
        appendCard("VoiceOps Live", `Connected to ${escapeHtml(state.orgId)} (clearance=${clr})`);
        if (resumeTabAfterReconnect) {
          const wantMic = resumeMicAfterReconnect;
          resumeTabAfterReconnect = false;
          resumeMicAfterReconnect = false;
          if (wantMic) micEnabled = true;
          toggleTabAudio(true);
        } else if (resumeMicAfterReconnect) {
          resumeMicAfterReconnect = false;
          void toggleMicCapture();
        }
        render();
      } else if (ev.type === "ws_close") {
        const wasConn = connected;
        const willAutoReconnect = Boolean(wasConn && !ev.manualDisconnect && !manualDisconnect && ev.code === 1006 && !autoReconnecting);
        manualDisconnect = false;
        if (willAutoReconnect) {
          resumeMicAfterReconnect = micEnabled;
          resumeTabAfterReconnect = voiceAudioEnabled;
        }
        connected = false;
        resetTurnController();
        if (micEnabled) stopMicCapture();
        if (voiceAudioEnabled) {
          voiceAudioEnabled = false;
          try { chrome.runtime?.sendMessage({ type: "KIP_TAB_AUDIO_STOP" }); } catch {}
        }
        const reason = ev.reason || "Closed";
        addLog("WS_CLOSE", `code=${ev.code} clean=${ev.clean} reason=${reason}`);
        if (willAutoReconnect) {
          autoReconnecting = true;
          addLog("WS", "Unexpected WS 1006 drop — auto-reconnecting in 1.5s...");
          appendCard("VoiceOps Reconnecting", "Connection dropped (1006) — reconnecting automatically...", { alert: true });
          setTimeout(() => {
            autoReconnecting = false;
            if (!connected) void connectVoiceWs();
          }, 1500);
        } else if (!wasConn || ev.code !== 1000) {
          appendCard("VoiceOps Disconnected", `WS code ${ev.code}: ${escapeHtml(reason)}`, { alert: true });
        }
        render();
      } else if (ev.type === "audio_started_from_action") {
        voiceAudioEnabled = true;
        clearPermissionCards();
        if (micEnabled) {
          stopLocalMicNodes();
          chrome.runtime.sendMessage({ type: "KIP_MIC_MIX_SET", enabled: true }, (r) => {
            if (r?.ok) addLog("MIC", "Dual Mic + Tab Audio mixing active (16kHz PCM)");
            else micEnabled = false;
            render();
          });
        } else {
          addLog("AUDIO", "Live Meet Tab Audio enabled via toolbar icon.");
          render();
        }
      } else if (ev.type === "mic_mix_ready") {
        micEnabled = true;
        addLog("MIC", "Dual Mic + Tab Audio mixing active (16kHz PCM)");
        render();
      } else if (ev.type === "audio_error_from_action") {
        voiceAudioEnabled = false;
        addLog("AUDIO_ERR", ev.error || "Tab audio permission failed.");
        appendCard("Voice Audio Permission", escapeHtml(ev.error || "Tab audio permission failed."), { alert: true });
        render();
      } else if (ev.type === "ws_error") {
        addLog("WS_ERR", ev.error || "WebSocket transport error");
      } else if (ev.type === "ws_message") {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === "voiceops_floor_request") {
            addLog("G4_FLOOR", `${msg.reason}: ${msg.conflict_summary}`);
            appendCard(
              "G4 Policy Conflict — Floor Requested",
              `<strong>${escapeHtml(msg.reason || "Policy Conflict")}</strong><br/>${escapeHtml(msg.conflict_summary || "")}`,
              {
                alert: true,
                copyText: `[KallanaiX G4 Alert] ${msg.reason}: ${msg.conflict_summary}`,
                grantFloor: true,
              }
            );
          } else if (msg.type === "voiceops_tool_call" || msg.type === "voiceops_tool_event") {
            const tName = msg.tool || msg.name || "mcp_tool";
            const tRes = msg.result || msg.arguments || {};
            const br = tRes?.bridge_result;
            const isDeny = Boolean(
              ["DENIED", "RATE_LIMITED", "BLOCKED", "ROLLED_BACK"].includes(String(tRes?.status || "").toUpperCase()) ||
              (tName === "execute_action" && (msg.isError || tRes?.isError || tRes?.error))
            );
            const receiptId = tRes?.audit_receipt_id ? String(tRes.audit_receipt_id) : "";
            const kipBase = state.kipUrl.replace(/\/+$/, "");
            const targetTab = isDeny || tName === "execute_action" ? "actions" : "system";
            const traceUrl = `${kipBase}/v2/activity?tab=${targetTab}&org=${encodeURIComponent(state.orgId)}`;
            addLog(isDeny ? "TOOL_DENY" : "TOOL", `${tName}${receiptId ? ` receipt=${receiptId}` : ""}${br?.issue_url ? ` -> ${br.issue_url}` : ""}`);
            const issueHtml = br?.issue_url
              ? `<br/><a href="${escapeHtml(br.issue_url)}" target="_blank" rel="noopener noreferrer">Open GitHub Issue #${escapeHtml(String(br.issue_number || ""))} (${escapeHtml(String(br.repo || ""))}) ↗</a>`
              : (br?.status === "integration_missing" || br?.status === "dispatch_failed")
              ? `<div style="color:#fbbf24;margin-top:4px"><strong>External Issue Not Created:</strong> ${escapeHtml(String(br.warning || br.error || "GitHub integration is not configured."))} <a href="${escapeHtml(`${kipBase}/v2/sources?org=${encodeURIComponent(state.orgId)}`)}" target="_blank" rel="noopener noreferrer">Configure GitHub ↗</a></div>`
              : "";
            const receiptHtml = receiptId ? `<br/><code>Receipt: ${escapeHtml(receiptId)}</code>` : "";
            const reasonHtml = isDeny && tRes?.error ? `<div style="color:#f87171;margin-top:4px">${escapeHtml(String(tRes.error))}</div>` : "";
            const traceHtml = `<br/><a href="${escapeHtml(traceUrl)}" target="_blank" rel="noopener noreferrer">${isDeny ? "Route Denial to Trace Logs ↗" : "Inspect in Trace Logs ↗"}</a>`;
            appendCard(
              `${isDeny ? "KX Gate Denied" : "MCP Tool"}: ${escapeHtml(tName)}`,
              `${escapeHtml(JSON.stringify(tRes).slice(0, 220))}${reasonHtml}${receiptHtml}${issueHtml}${traceHtml}`,
              {
                tone: isDeny ? "deny" : "allow",
                copyText: br?.issue_url
                  ? `[KallanaiX P1 Incident] ${br.issue_url}`
                  : receiptId
                  ? `[KallanaiX ${isDeny ? "DENIED" : "OK"}: ${tName}] Receipt=${receiptId}`
                  : "",
              }
            );
          } else if (msg.type === "voiceops_error") {
            addLog("ERR", msg.error || "Unknown VoiceOps error");
            appendCard("VoiceOps Error", escapeHtml(msg.error || "Unknown error"), { alert: true });
          } else if (msg.serverContent) {
            const sc = msg.serverContent;
            if (sc.interrupted) {
              const inKey = `in:${turnSeq}`;
              const outKey = `out:${turnSeq}`;
              const finIn = (transcriptBuffer.get(inKey) || liveInTranscript).trim();
              const finOut = (transcriptBuffer.get(outKey) || liveOutTranscript).trim();
              transcriptBuffer.delete(inKey);
              transcriptBuffer.delete(outKey);
              if (finIn) {
                addLog("HEARD", finIn);
                sealLiveCard("live_in");
                liveInTranscript = "";
              }
              if (finOut) {
                addLog("AGENT", finOut);
                sealLiveCard("live_out");
                liveOutTranscript = "";
              }
              turnState = TURN_USER_SPEAKING;
              turnSeq += 1;
            }
            const inText = sc.interimInputTranscription?.text || sc.inputTranscription?.text || "";
            if (inText) {
              if (turnState === TURN_IDLE || turnState === TURN_AGENT_SPEAKING) {
                if (turnState === TURN_AGENT_SPEAKING && liveOutTranscript.trim()) {
                  addLog("AGENT", liveOutTranscript.trim());
                  sealLiveCard("live_out");
                  liveOutTranscript = "";
                }
                turnState = TURN_USER_SPEAKING;
                turnSeq += 1;
              }
              const inKey = `in:${turnSeq}`;
              liveInTranscript = coalesceTranscript(inKey, inText);
              const heardNow = liveInTranscript.trim();
              if (heardNow) {
                scheduleLiveCardUpdate("live_in", "Participant (Live Mic)", heardNow);
              }
            }
            const cleanStewardText = (raw) =>
              String(raw || "")
                .replace(/<!--[\s\S]*?(?:-->|$)/g, "")
                .replace(/^[\s\S]*?-->/g, "")
                .replace(/<\s*(?:no speech detected|noise|silence|inaudible)\s*>/gi, "")
                .replace(/\[SILENT\]/gi, "")
                .trim();

            if (sc.outputTranscription?.text) {
              const chunk = cleanStewardText(sc.outputTranscription.text);
              if (chunk) {
                if (turnState !== TURN_AGENT_SPEAKING) {
                  if (liveInTranscript.trim()) {
                    addLog("HEARD", liveInTranscript.trim());
                    sealLiveCard("live_in");
                    transcriptBuffer.delete(`in:${turnSeq}`);
                    liveInTranscript = "";
                  }
                  turnState = TURN_AGENT_SPEAKING;
                }
                const outKey = `out:${turnSeq}`;
                liveOutTranscript = coalesceTranscript(outKey, chunk);
                const saidNow = cleanStewardText(liveOutTranscript);
                const stewardLabel = `${(state.agentName || "KallanaiX").trim() || "KallanaiX"} · Enterprise Knowledge Steward`;
                if (saidNow && !/^[\s.…]+$/.test(saidNow)) {
                  scheduleLiveCardUpdate("live_out", stewardLabel, saidNow, { copyText: saidNow });
                }
              }
            }
            if (sc.modelTurn?.parts && !sc.outputTranscription?.text) {
              const pTxt = cleanStewardText(
                sc.modelTurn.parts.map((p) => (p.thought ? "" : p.text || "")).join("")
              );
              if (pTxt) {
                if (turnState !== TURN_AGENT_SPEAKING) {
                  if (liveInTranscript.trim()) {
                    addLog("HEARD", liveInTranscript.trim());
                    sealLiveCard("live_in");
                    transcriptBuffer.delete(`in:${turnSeq}`);
                    liveInTranscript = "";
                  }
                  turnState = TURN_AGENT_SPEAKING;
                }
                const outKey = `out:${turnSeq}`;
                liveOutTranscript = coalesceTranscript(outKey, pTxt);
                const saidNow = cleanStewardText(liveOutTranscript);
                const stewardLabel = `${(state.agentName || "KallanaiX").trim() || "KallanaiX"} · Enterprise Knowledge Steward`;
                if (saidNow && !/^[\s.…]+$/.test(saidNow)) {
                  scheduleLiveCardUpdate("live_out", stewardLabel, saidNow, { copyText: saidNow });
                }
              }
            }
            if (sc.turnComplete || sc.generationComplete) {
              const inKey = `in:${turnSeq}`;
              const outKey = `out:${turnSeq}`;
              const heard = (transcriptBuffer.get(inKey) || liveInTranscript).trim();
              const said = cleanStewardText(transcriptBuffer.get(outKey) || liveOutTranscript);
              transcriptBuffer.delete(inKey);
              transcriptBuffer.delete(outKey);
              liveInTranscript = "";
              liveOutTranscript = "";
              if (heard) {
                addLog("HEARD", heard);
                sealLiveCard("live_in");
              }
              if (said && !/^[\s.…]+$/.test(said)) {
                addLog("AGENT", said);
                sealLiveCard("live_out");
              }
              turnState = TURN_IDLE;
            }
          }
        } catch {}
      }
    });
    wsPort.onDisconnect.addListener(() => {
      wsPort = null;
      connected = false;
    });
    return wsPort;
  }

  let lastConnectAt = 0;
  let autoReconnecting = false;
  let manualDisconnect = false;
  let resumeMicAfterReconnect = false;
  let resumeTabAfterReconnect = false;

  async function connectVoiceWs() {
    if (connected && wsPort) {
      if (Date.now() - lastConnectAt < 1200) return;
      manualDisconnect = true;
      addLog("WS", "Disconnecting VoiceOps WebSocket.");
      if (micEnabled) stopMicCapture();
      if (voiceAudioEnabled) {
        voiceAudioEnabled = false;
        try { chrome.runtime?.sendMessage({ type: "KIP_TAB_AUDIO_STOP" }); } catch {}
      }
      wsPort.postMessage({ type: "ws_close" });
      return;
    }
    manualDisconnect = false;
    const tokResp = await mcpCall("/api/v1/mcp/ws-token");
    addLog("AUTH", `WS token check /api/v1/mcp/ws-token -> HTTP ${tokResp.status}`);
    if (!tokResp.ok || !tokResp.data?.ws_token) {
      appendCard(
        "VoiceOps Auth Failed",
        `HTTP ${tokResp.status}: ${escapeHtml(tokResp.error || JSON.stringify(tokResp.data))}. Sign in to KIP in this Chrome profile first.`,
        { alert: true }
      );
      return;
    }

    const wsBase = state.kipUrl.replace(/\/+$/, "").replace(/^http/i, "ws");
    const clr = state.externalGuest ? "Public" : state.clearance;
    const mMode = state.meetingMode || "observer";
    const aName = (state.agentName || "KallanaiX").trim() || "KallanaiX";
    const url = `${wsBase}/api/v1/mcp/voice-live?organization_id=${encodeURIComponent(state.orgId)}&clearance=${encodeURIComponent(clr)}&external_guest=${state.externalGuest}&floor_control=true&meeting_mode=${encodeURIComponent(mMode)}&agent_name=${encodeURIComponent(aName)}&ws_token=${encodeURIComponent(tokResp.data.ws_token)}`;
    addLog("WS", `Connecting via background worker (org=${state.orgId}, mode=${mMode}, name=${aName}, clearance=${clr})`);
    const port = ensureWsPort();
    if (port) port.postMessage({ type: "ws_connect", url });
  }

  function sendToVoiceWs(text) {
    if (!connected || !wsPort) {
      return queryMcpDirectly(text);
    }
    addLog("SEND_WS", text.slice(0, 100));
    if (!text.startsWith("[Meet Live Caption]:")) {
      appendCard("You (Text)", escapeHtml(text));
    }
    wsPort.postMessage({
      type: "ws_send",
      data: JSON.stringify({
        clientContent: {
          turns: [{ role: "user", parts: [{ text }] }],
          turnComplete: true,
        },
      }),
    });
  }

  function toggleTabAudio(forceState) {
    const next = typeof forceState === "boolean" ? forceState : !voiceAudioEnabled;
    if (next && !connected) {
      addLog("AUDIO", "Connect VoiceOps first to stream live tab audio.");
      appendCard("Voice Audio", "Click <strong>Connect VoiceOps</strong> first to stream tab audio.", { alert: true });
      return;
    }
    if (typeof chrome === "undefined" || !chrome.runtime?.sendMessage) {
      appendCard("Refresh Meet Tab", "Extension was reloaded — refresh this Google Meet tab once.", { alert: true });
      return;
    }
    chrome.runtime.sendMessage(
      { type: next ? "KIP_TAB_AUDIO_START" : "KIP_TAB_AUDIO_STOP", micMix: micEnabled },
      (resp) => {
        if (next && !resp?.ok) {
          voiceAudioEnabled = false;
          const errMsg = resp?.error || "Unable to start tab audio capture";
          const friendly = errMsg.includes("activeTab")
            ? "Click the KallanaiX extension icon in Chrome's top-right toolbar once to grant tab audio permission for this Meet tab."
            : errMsg;
          addLog("AUDIO_ERR", friendly);
          appendCard("Voice Audio Permission", escapeHtml(friendly), { alert: true });
        } else {
          voiceAudioEnabled = next;
          if (next) {
            clearPermissionCards();
            if (micEnabled) {
              stopLocalMicNodes();
              if (resp?.micMix) {
                addLog("MIC", "Dual Mic + Tab Audio mixing active (16kHz PCM)");
              } else {
                chrome.runtime.sendMessage({ type: "KIP_MIC_MIX_SET", enabled: true }, (r) => {
                  if (r?.ok) addLog("MIC", "Dual Mic + Tab Audio mixing active (16kHz PCM)");
                  else micEnabled = false;
                  render();
                });
              }
            }
          } else if (micEnabled) {
            // Hand mic capture back to content.js when Tab Audio is turned OFF
            micEnabled = false;
            void toggleMicCapture();
          }
          addLog("AUDIO", `Live Meet Tab Audio=${voiceAudioEnabled}`);
        }
        render();
      }
    );
  }

  if (typeof chrome !== "undefined" && chrome.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener((msg) => {
      if (!msg) return;
      if (msg.type === "KIP_ACTION_TAB_AUDIO_READY") {
        voiceAudioEnabled = true;
        clearPermissionCards();
        if (micEnabled) {
          stopLocalMicNodes();
          chrome.runtime.sendMessage({ type: "KIP_MIC_MIX_SET", enabled: true }, (r) => {
            if (r?.ok) addLog("MIC", "Dual Mic + Tab Audio mixing active (16kHz PCM)");
            else micEnabled = false;
            render();
          });
        } else {
          addLog("AUDIO", "Tab Audio permission granted via toolbar icon (16kHz PCM ready).");
          render();
        }
      } else if (msg.type === "KIP_ACTION_TAB_AUDIO_ERROR") {
        voiceAudioEnabled = false;
        addLog("AUDIO_ERR", msg.error || "Tab audio permission failed.");
        appendCard("Voice Audio Permission", escapeHtml(msg.error || "Tab audio permission failed."), { alert: true });
        render();
      }
    });
  }

  function stopLocalMicNodes() {
    try { micWorklet?.disconnect(); } catch {}
    try { micCtx?.close(); } catch {}
    try { micStream?.getTracks().forEach((t) => t.stop()); } catch {}
    micWorklet = null;
    micCtx = null;
    micStream = null;
  }

  function stopMicCapture() {
    stopLocalMicNodes();
    if (voiceAudioEnabled) {
      try { chrome.runtime?.sendMessage({ type: "KIP_MIC_MIX_SET", enabled: false }); } catch {}
    }
    micEnabled = false;
  }

  async function toggleMicCapture() {
    if (micEnabled) {
      stopMicCapture();
      addLog("MIC", "Local Mic=OFF");
      render();
      return;
    }
    if (!connected || !wsPort) {
      appendCard("Mic", "Click <strong>Connect VoiceOps</strong> first.", { alert: true });
      return;
    }
      if (voiceAudioEnabled) {
      chrome.runtime.sendMessage({ type: "KIP_MIC_MIX_SET", enabled: true }, (r) => {
        if (r?.ok) {
          micEnabled = true;
          addLog("MIC", "Dual Mic + Tab Audio mixing active (16kHz PCM)");
        } else {
          micEnabled = false;
          addLog("MIC_ERR", r?.error || "Grant mic permission in the opened tab to mix Mic + Tab Audio.");
        }
        render();
      });
      return;
    }
    try {
      micStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: false,
      });
      micCtx = new AudioContext({ sampleRate: 16000 });
      if (micCtx.state === "suspended") await micCtx.resume();
      const workletCode = `
        class Mic16k extends AudioWorkletProcessor {
          constructor() {
            super();
            this._buf = new Int16Array(1600);
            this._offset = 0;
            this._phase = 0;
            this._prev = 0;
          }
          process(inputs) {
            const ch = inputs[0]?.[0];
            if (!ch || !ch.length) return true;
            const step = sampleRate / 16000;
            let pos = this._phase;
            while (pos < ch.length) {
              const idx = Math.floor(pos);
              const frac = pos - idx;
              const s0 = idx === 0 && pos < 1 ? this._prev : ch[idx];
              const s1 = idx + 1 < ch.length ? ch[idx + 1] : ch[ch.length - 1];
              const sample = Math.max(-1, Math.min(1, s0 + (s1 - s0) * frac));
              this._buf[this._offset++] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
              if (this._offset >= this._buf.length) {
                this.port.postMessage(this._buf.buffer, [this._buf.buffer]);
                this._buf = new Int16Array(1600);
                this._offset = 0;
              }
              pos += step;
            }
            this._phase = pos - ch.length;
            this._prev = ch[ch.length - 1] || 0;
            return true;
          }
        }
        registerProcessor("mic-16k", Mic16k);
      `;
      const url = URL.createObjectURL(new Blob([workletCode], { type: "application/javascript" }));
      await micCtx.audioWorklet.addModule(url);
      URL.revokeObjectURL(url);
      const src = micCtx.createMediaStreamSource(micStream);
      micWorklet = new AudioWorkletNode(micCtx, "mic-16k");
      let loggedFirstSpeech = false;
      micWorklet.port.onmessage = (e) => {
        if (!connected || !wsPort) return;
        const bytes = new Uint8Array(e.data);
        if (!loggedFirstSpeech) {
          const i16 = new Int16Array(e.data);
          let peak = 0;
          for (let i = 0; i < i16.length; i += 8) {
            const a = Math.abs(i16[i]);
            if (a > peak) peak = a;
          }
          if (peak > 120) {
            loggedFirstSpeech = true;
            addLog("MIC", `Audio signal detected (peak=${peak}, streaming 16kHz PCM)`);
          }
        }
        let bin = "";
        for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
        wsPort.postMessage({
          type: "ws_send",
          data: JSON.stringify({
            realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data: btoa(bin) } },
          }),
        });
      };
      const zeroGain = micCtx.createGain();
      zeroGain.gain.value = 0;
      src.connect(micWorklet);
      micWorklet.connect(zeroGain);
      zeroGain.connect(micCtx.destination);
      micEnabled = true;
      addLog("MIC", "Local Mic=ON (16kHz PCM with echoCancellation)");
      render();
    } catch (err) {
      stopMicCapture();
      addLog("MIC_ERR", String(err));
      appendCard("Mic Error", escapeHtml(String(err)), { alert: true });
      render();
    }
  }

  function pollMeetCaptions() {
    // Only pause CC when BOTH local Mic and remote Tab Audio are streaming PCM directly.
    if (!captionsEnabled || (micEnabled && voiceAudioEnabled)) return;
    const captionRoot =
      document.querySelector('[role="region"][aria-label*="Caption" i]') ||
      document.querySelector(".a4cQT") ||
      document.querySelector(".iOzk7") ||
      document.querySelector('[jsname="dsyhDe"]');
    if (!captionRoot || captionRoot.tagName === "BUTTON") return;
    // Read leaf caption blocks only (avoid matching both parent div and child span)
    let rawEls = Array.from(captionRoot.querySelectorAll('.VbkSUe, [jsname="tgaKEf"]'));
    if (rawEls.length === 0) {
      rawEls = Array.from(captionRoot.querySelectorAll("span"));
    }
    const lines = [];
    for (const el of rawEls) {
      if (
        el.closest("button") ||
        el.closest('[role="button"]') ||
        el.closest('[role="tooltip"]') ||
        el.classList.contains("google-material-icons")
      ) {
        continue;
      }
      const t = (el.innerText || el.textContent || "")
        .replace(/arrow_downward\s*Jump to bottom/gi, "")
        .replace(/arrow_downward/gi, "")
        .replace(/\s+/g, " ")
        .trim();
      const speakerLabel = (
        el.parentElement?.parentElement?.querySelector(".KcIKyf, .zs7s8d, .NWpY1d")?.textContent || ""
      ).trim().toLowerCase();
      if (micEnabled && speakerLabel === "you") {
        continue;
      }
      if (
        t.length > 12 &&
        !t.includes("content_copy") &&
        !t.includes("closed_caption") &&
        !t.includes("translate_spark") &&
        !t.includes("summarize_auto") &&
        !/^(close)+$/i.test(t) &&
        !lines.includes(t)
      ) {
        lines.push(t);
      }
    }
    const snippet = (lines[lines.length - 1] || "").trim();
    if (!snippet || snippet === lastCaptionHash) return;
    lastCaptionHash = snippet;
    // Compute only newly appended words since lastSentPrefix so old sentences are never re-sent.
    let delta = snippet;
    if (lastSentPrefix && snippet.startsWith(lastSentPrefix)) {
      delta = snippet.slice(lastSentPrefix.length).trim();
    } else if (lastSentPrefix) {
      const words = lastSentPrefix.split(" ");
      const tail = words.slice(-4).join(" ");
      const idx = tail ? snippet.lastIndexOf(tail) : -1;
      if (idx !== -1) {
        delta = snippet.slice(idx + tail.length).trim();
      }
    }
    if (!delta || delta.length < 4) return;
    pendingCaption = snippet;
    if (flushTimer) clearTimeout(flushTimer);
    const flushCaption = () => {
      const fullSettled = pendingCaption.trim();
      pendingCaption = "";
      if (!fullSettled) return;
      let toSend = fullSettled;
      if (lastSentPrefix && fullSettled.startsWith(lastSentPrefix)) {
        toSend = fullSettled.slice(lastSentPrefix.length).trim();
      } else if (lastSentPrefix) {
        const tail = lastSentPrefix.split(" ").slice(-4).join(" ");
        const idx = tail ? fullSettled.lastIndexOf(tail) : -1;
        if (idx !== -1) toSend = fullSettled.slice(idx + tail.length).trim();
      }
      lastSentPrefix = fullSettled;
      if (!toSend || toSend.length < 4) return;
      if (!connected || !wsPort) {
        addLog("CC_SKIP", `Disconnected — skipped CC (${toSend.slice(0, 60)})`);
        return;
      }
      addLog("CC", toSend);
      appendCard("Participant (Meet CC)", escapeHtml(toSend));
      sendToVoiceWs(`[Meet Live Caption]: ${toSend}`);
    };
    const aName = (state.agentName || "KallanaiX").trim().toLowerCase();
    const addressedDirectly = aName ? delta.toLowerCase().includes(aName) : false;
    if (delta.length >= 220) {
      flushCaption();
    } else {
      flushTimer = setTimeout(flushCaption, addressedDirectly ? 1500 : 7000);
    }
  }
  setInterval(pollMeetCaptions, 2000);

  function render() {
    if (collapsed) {
      root.innerHTML = `<button id="kx-meet-toggle">KallanaiX VoiceOps ${connected ? "● LIVE" : ""}</button>`;
      document.getElementById("kx-meet-toggle").onclick = () => {
        collapsed = false;
        render();
      };
      return;
    }

    root.innerHTML = `
      <div id="kx-meet-panel">
        <div class="kx-m-hdr">
          <span class="kx-m-title">${escapeHtml((state.agentName || "KallanaiX").trim() || "KallanaiX")} · Enterprise Knowledge Steward · <small style="font-weight:500;color:${connected ? "#5cc8b2" : "#8aa2ad"}">${connected ? "gemini-3.8-live" : "MCP HTTP"}</small></span>
          <button id="kx-m-hide" class="kx-m-btn">Minimize</button>
        </div>
        <div class="kx-m-tabs">
          <button id="kx-tab-feed" class="kx-m-tab ${activeTab === "feed" ? "active" : ""}">Bridge</button>
          <button id="kx-tab-logs" class="kx-m-tab ${activeTab === "logs" ? "active" : ""}">Logs (${bridgeLogs.length})</button>
        </div>
        <div class="kx-m-row">
          <input id="kx-m-url" class="kx-m-input" value="${escapeHtml(state.kipUrl)}" placeholder="KIP URL" />
          <input id="kx-m-org" class="kx-m-input" style="max-width:120px" value="${escapeHtml(state.orgId)}" placeholder="Org ID" />
        </div>
        <div class="kx-m-row">
          <select id="kx-m-mode" class="kx-m-input" style="max-width:170px" title="Meeting behavior mode">
            <option value="observer" ${state.meetingMode === "observer" ? "selected" : ""}>Mode: Silent Observer</option>
            <option value="active" ${state.meetingMode === "active" ? "selected" : ""}>Mode: Active Participant</option>
            <option value="guard_only" ${state.meetingMode === "guard_only" ? "selected" : ""}>Mode: G4 Guard Only</option>
          </select>
          <input id="kx-m-name" class="kx-m-input" value="${escapeHtml(state.agentName || "KallanaiX")}" placeholder="Agent Name (e.g. KallanaiX)" title="Name participants use to address the AI in this call" />
        </div>
        <div class="kx-m-row">
          <button id="kx-m-ws" class="kx-m-btn ${connected ? "warn" : "primary"}">${connected ? "Disconnect Live" : "Connect VoiceOps"}</button>
          <button id="kx-m-mic" class="kx-m-btn ${micEnabled ? "primary" : ""}" title="Streams your own microphone (16kHz PCM) to VoiceOps">Mic: ${micEnabled ? "ON" : "OFF"}</button>
          <button id="kx-m-audio" class="kx-m-btn ${voiceAudioEnabled ? "primary" : ""}" title="Streams remote Meet tab audio (16kHz PCM) to VoiceOps">Tab: ${voiceAudioEnabled ? "ON" : "OFF"}</button>
          <button id="kx-m-guest" class="kx-m-btn ${state.externalGuest ? "warn" : ""}" title="Clamps KIP responses to Public clearance">Guest: ${state.externalGuest ? "ON" : "OFF"}</button>
          <button id="kx-m-cap" class="kx-m-btn" title="Auto-forwards Meet CC captions to KIP when Google Meet CC is on">CC: ${captionsEnabled ? "ON" : "OFF"}</button>
        </div>
        <div class="kx-m-row">
          <input id="kx-m-q" class="kx-m-input" placeholder="Ask the Enterprise Knowledge Steward..." />
          <button id="kx-m-send" class="kx-m-btn primary">Ask</button>
          <button id="kx-m-copy-feed" class="kx-m-btn" title="Copy entire Bridge conversation to clipboard">Copy Chat</button>
        </div>
        <div id="kx-m-feed" class="kx-m-feed" style="display:${activeTab === "feed" ? "flex" : "none"}">
          ${connected && !voiceAudioEnabled && !micEnabled && !captionsEnabled ? `<div class="kx-m-card alert"><div class="kx-m-meta">Audio Setup</div>Click the <strong>K</strong> extension icon in Chrome's top-right toolbar once to enable live Meet Tab Audio.</div>` : ""}
          <div class="kx-m-card">${connected ? "Steward active — monitoring context &amp; policy constraints." : "Steward standby — click <strong>Connect VoiceOps</strong> to monitor context &amp; policy constraints."}</div>
        </div>
        <div id="kx-m-logs-wrap" class="kx-m-feed" style="display:${activeTab === "logs" ? "flex" : "none"}">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px">
            <span style="font-size:10.5px;color:#8aa2ad">Auto-streamed to KIP on connect / CC / Ask</span>
            <div style="display:flex;gap:6px">
              <button id="kx-m-copy-logs" class="kx-m-btn">Copy Logs</button>
              <button id="kx-m-clear-logs" class="kx-m-btn">Clear</button>
            </div>
          </div>
          <div id="kx-m-logs-list" style="display:flex;flex-direction:column;gap:4px"></div>
        </div>
      </div>
    `;

    document.getElementById("kx-m-hide").onclick = () => { collapsed = true; render(); };
    document.getElementById("kx-tab-feed").onclick = () => { activeTab = "feed"; render(); };
    document.getElementById("kx-tab-logs").onclick = () => { activeTab = "logs"; render(); renderLogsList(); };
    document.getElementById("kx-m-clear-logs").onclick = () => { bridgeLogs.length = 0; renderLogsList(); };
    document.getElementById("kx-m-copy-logs").onclick = () => {
      const btn = document.getElementById("kx-m-copy-logs");
      const out = bridgeLogs.length
        ? [...bridgeLogs].reverse().map((l) => `[${l.ts}] [${l.level}] ${l.msg}`).join("\n")
        : "No bridge logs yet.";
      void navigator.clipboard?.writeText(out);
      if (btn) {
        btn.textContent = "Copied!";
        setTimeout(() => { btn.textContent = "Copy Logs"; }, 1500);
      }
    };
    document.getElementById("kx-m-copy-feed").onclick = () => {
      const btn = document.getElementById("kx-m-copy-feed");
      const tmp = document.createElement("div");
      const lines = [...feedCards].reverse().map((c) => {
        tmp.innerHTML = c.htmlBody || "";
        const txt = (tmp.innerText || tmp.textContent || "").trim();
        return `[${c.title}]\n${txt}`;
      });
      const out = lines.length ? lines.join("\n\n") : "No bridge conversation yet.";
      void navigator.clipboard?.writeText(out);
      if (btn) {
        btn.textContent = "Copied!";
        setTimeout(() => { btn.textContent = "Copy Chat"; }, 1500);
      }
    };
    if (activeTab === "logs") renderLogsList();
    else renderFeedList();

    const hdr = root.querySelector(".kx-m-hdr");
    if (hdr) {
      let dragging = false, startX = 0, startY = 0, origLeft = 0, origTop = 0;
      hdr.onmousedown = (e) => {
        if (e.target && e.target.tagName === "BUTTON") return;
        dragging = true;
        const rect = root.getBoundingClientRect();
        startX = e.clientX;
        startY = e.clientY;
        origLeft = rect.left;
        origTop = rect.top;
        root.style.right = "auto";
        root.style.left = `${origLeft}px`;
        root.style.top = `${origTop}px`;
        const onMove = (mv) => {
          if (!dragging) return;
          root.style.left = `${Math.max(8, origLeft + mv.clientX - startX)}px`;
          root.style.top = `${Math.max(8, origTop + mv.clientY - startY)}px`;
        };
        const onUp = () => {
          dragging = false;
          window.removeEventListener("mousemove", onMove);
          window.removeEventListener("mouseup", onUp);
        };
        window.addEventListener("mousemove", onMove);
        window.addEventListener("mouseup", onUp);
      };
    }

    document.getElementById("kx-m-url").onchange = (e) => {
      state.kipUrl = e.target.value.trim();
      chrome.storage?.local?.set({ kxMeetState: state });
    };
    document.getElementById("kx-m-org").onchange = (e) => {
      state.orgId = e.target.value.trim();
      chrome.storage?.local?.set({ kxMeetState: state });
    };
    const pushSessionModeUpdate = () => {
      chrome.storage?.local?.set({ kxMeetState: state });
      addLog("MODE", `mode=${state.meetingMode} name=${state.agentName}`);
      if (connected && wsPort) {
        wsPort.postMessage({
          type: "ws_send",
          data: JSON.stringify({
            type: "session_update",
            external_guest: state.externalGuest,
            meeting_mode: state.meetingMode,
            agent_name: state.agentName,
          }),
        });
      }
    };
    document.getElementById("kx-m-mode").onchange = (e) => {
      state.meetingMode = e.target.value;
      pushSessionModeUpdate();
    };
    document.getElementById("kx-m-name").onchange = (e) => {
      state.agentName = e.target.value.trim() || "KallanaiX";
      pushSessionModeUpdate();
    };
    document.getElementById("kx-m-ws").onclick = connectVoiceWs;
    document.getElementById("kx-m-mic").onclick = () => void toggleMicCapture();
    document.getElementById("kx-m-audio").onclick = () => toggleTabAudio();
    document.getElementById("kx-m-guest").onclick = () => {
      state.externalGuest = !state.externalGuest;
      addLog("GUEST", `KIP Guest Clamp=${state.externalGuest}`);
      chrome.storage?.local?.set({ kxMeetState: state });
      if (connected && wsPort) {
        wsPort.postMessage({ type: "ws_send", data: JSON.stringify({ type: "session_update", external_guest: state.externalGuest }) });
      }
      render();
    };
    document.getElementById("kx-m-cap").onclick = () => {
      captionsEnabled = !captionsEnabled;
      addLog("CC", `Read Meet CC=${captionsEnabled}`);
      render();
    };
    document.getElementById("kx-m-send").onclick = () => {
      const inp = document.getElementById("kx-m-q");
      const val = inp.value.trim();
      if (!val) return;
      inp.value = "";
      sendToVoiceWs(val);
    };
    document.getElementById("kx-m-q").onkeydown = (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        document.getElementById("kx-m-send").click();
      }
    };
  }

  chrome.storage?.local?.get(["kxMeetState"], (res) => {
    if (res?.kxMeetState) {
      state = { ...DEFAULTS, ...res.kxMeetState };
      if (!state.agentName || ["kale", "gemini"].includes(state.agentName.trim().toLowerCase())) {
        state.agentName = DEFAULTS.agentName;
      }
    }
    render();
  });
})();
