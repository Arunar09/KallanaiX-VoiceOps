// Background service worker:
// 1. Proxies authenticated KIP MCP JSON-RPC calls (credentials: "include")
// 2. Hosts the VoiceOps WebSocket so Chrome attaches SameSite=Lax kip_session cookies via host_permissions
// 3. Coordinates MV3 tabCapture + offscreen 16kHz PCM streaming into VoiceOps WebSocket.

let activeWs = null;
let activeWsUrl = "";
let activePort = null;
let wsKeepaliveTimer = null;
let manualDisconnect = false;

function stopWsKeepalive() {
  if (wsKeepaliveTimer) {
    clearInterval(wsKeepaliveTimer);
    wsKeepaliveTimer = null;
  }
}

async function ensureOffscreen() {
  const existing = await chrome.offscreen.hasDocument();
  if (!existing) {
    await chrome.offscreen.createDocument({
      url: "offscreen.html",
      reasons: ["USER_MEDIA"],
      justification: "Stream live Google Meet tab audio to KallanaiX VoiceOps",
    });
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return false;

  if (msg.type === "audio_pcm") {
    if (activeWs && activeWs.readyState === WebSocket.OPEN && msg.data) {
      activeWs.send(
        JSON.stringify({
          realtimeInput: {
            audio: { mimeType: "audio/pcm;rate=16000", data: msg.data },
          },
        })
      );
    }
    return false;
  }

  if (msg.type === "KIP_TAB_AUDIO_START") {
    const tabId = sender?.tab?.id;
    if (!tabId) {
      sendResponse({ ok: false, error: "No active Meet tab ID." });
      return false;
    }
    (async () => {
      try {
        if (await chrome.offscreen.hasDocument()) {
          await new Promise((res) =>
            chrome.runtime.sendMessage({ target: "offscreen", type: "stop_audio" }, () => res())
          );
        }
      } catch {}
      chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, async (streamId) => {
        if (chrome.runtime.lastError || !streamId) {
          sendResponse({ ok: false, error: chrome.runtime.lastError?.message || "tabCapture failed" });
          return;
        }
        try {
          await ensureOffscreen();
          chrome.runtime.sendMessage(
            { target: "offscreen", type: "start_audio", streamId, micMix: Boolean(msg.micMix) },
            (r) => {
              if (r?.ok !== false) {
                try {
                  chrome.action.setBadgeText({ text: "ON", tabId });
                  chrome.action.setBadgeBackgroundColor({ color: "#10b981", tabId });
                } catch {}
              }
              sendResponse(r || { ok: true });
            }
          );
        } catch (e) {
          sendResponse({ ok: false, error: String(e) });
        }
      });
    })();
    return true;
  }

  if (msg.type === "KIP_TAB_AUDIO_STOP") {
    const tabId = sender?.tab?.id;
    chrome.runtime.sendMessage({ target: "offscreen", type: "stop_audio" }, () => {
      if (tabId) {
        try { chrome.action.setBadgeText({ text: "", tabId }); } catch {}
      }
      sendResponse({ ok: true });
    });
    return true;
  }

  if (msg.type === "KIP_MIC_MIX_SET") {
    ensureOffscreen()
      .then(() => {
        chrome.runtime.sendMessage(
          { target: "offscreen", type: "set_mic_mix", enabled: Boolean(msg.enabled) },
          (r) => {
            const err = String(r?.error || "");
            if (r && r.ok === false && /NotAllowed|Permission|denied/i.test(err)) {
              chrome.tabs.create({ url: chrome.runtime.getURL("mic-permission.html") });
            }
            sendResponse(r || { ok: true });
          }
        );
      })
      .catch((e) => sendResponse({ ok: false, error: String(e) }));
    return true;
  }

  if (msg.type === "KIP_EXT_MIC_GRANTED") {
    ensureOffscreen()
      .then(() => {
        chrome.runtime.sendMessage({ target: "offscreen", type: "set_mic_mix", enabled: true }, (r) => {
          if (activePort && r?.ok !== false) {
            try { activePort.postMessage({ type: "mic_mix_ready" }); } catch {}
          }
          sendResponse(r || { ok: true });
        });
      })
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (msg.type !== "KIP_MCP_FETCH") return false;

  const { baseUrl, path, method = "GET", body = null } = msg;
  const cleanBase = String(baseUrl || "").replace(/\/+$/, "");
  const url = `${cleanBase}${path}`;

  fetch(url, {
    method,
    credentials: "include",
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
    .then(async (res) => {
      const text = await res.text();
      let data = null;
      try {
        data = JSON.parse(text);
      } catch {
        data = { raw: text };
      }
      sendResponse({ ok: res.ok, status: res.status, data });
    })
    .catch((err) => {
      sendResponse({ ok: false, status: 0, error: String(err) });
    });

  return true;
});

chrome.action.onClicked.addListener(async (tab) => {
  if (!tab?.id) return;
  const tabId = tab.id;
  try {
    if (await chrome.offscreen.hasDocument()) {
      await new Promise((res) =>
        chrome.runtime.sendMessage({ target: "offscreen", type: "stop_audio" }, () => res())
      );
    }
  } catch {}
  chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, async (streamId) => {
    if (chrome.runtime.lastError || !streamId) {
      const errMsg = chrome.runtime.lastError?.message || "Unable to capture this tab's audio.";
      try {
        chrome.action.setBadgeText({ text: "ERR", tabId });
        chrome.action.setBadgeBackgroundColor({ color: "#ef4444", tabId });
      } catch {}
      if (activePort) {
        try { activePort.postMessage({ type: "audio_error_from_action", error: errMsg }); } catch {}
      }
      try {
        chrome.tabs.sendMessage(tabId, { type: "KIP_ACTION_TAB_AUDIO_ERROR", error: errMsg });
      } catch {}
      return;
    }
    try {
      await ensureOffscreen();
      chrome.runtime.sendMessage({ target: "offscreen", type: "start_audio", streamId }, (r) => {
        if (r?.ok === false) {
          const errMsg = r?.error || "Offscreen tab capture failed";
          try {
            chrome.action.setBadgeText({ text: "ERR", tabId });
            chrome.action.setBadgeBackgroundColor({ color: "#ef4444", tabId });
          } catch {}
          try {
            chrome.tabs.sendMessage(tabId, { type: "KIP_ACTION_TAB_AUDIO_ERROR", error: errMsg });
          } catch {}
          return;
        }
        try {
          chrome.action.setBadgeText({ text: "ON", tabId });
          chrome.action.setBadgeBackgroundColor({ color: "#10b981", tabId });
        } catch {}
        if (activePort) {
          try { activePort.postMessage({ type: "audio_started_from_action" }); } catch {}
        }
        try {
          chrome.tabs.sendMessage(tabId, { type: "KIP_ACTION_TAB_AUDIO_READY" });
        } catch {}
      });
    } catch (e) {
      try {
        chrome.tabs.sendMessage(tabId, { type: "KIP_ACTION_TAB_AUDIO_ERROR", error: String(e) });
      } catch {}
    }
  });
});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "kip-voice-ws") return;
  activePort = port;

  const postToPage = (payload) => {
    try {
      if (activePort) activePort.postMessage(payload);
    } catch {}
  };

  port.onMessage.addListener((msg) => {
    if (!msg) return;
    if (msg.type === "ws_connect") {
      manualDisconnect = false;
      if (activeWs && activeWs.readyState === WebSocket.OPEN && activeWsUrl === msg.url) {
        postToPage({ type: "ws_open" });
        return;
      }
      if (activeWs && (activeWs.readyState === WebSocket.OPEN || activeWs.readyState === WebSocket.CONNECTING)) {
        manualDisconnect = true;
        activeWs.close(1000, "Reconnect");
        manualDisconnect = false;
      }
      try {
        activeWsUrl = msg.url;
        activeWs = new WebSocket(msg.url);
      } catch (err) {
        activeWsUrl = "";
        postToPage({ type: "ws_error", error: String(err) });
        return;
      }
      activeWs.onopen = () => {
        stopWsKeepalive();
        void ensureOffscreen().catch(() => {});
        wsKeepaliveTimer = setInterval(() => {
          if (activeWs && activeWs.readyState === WebSocket.OPEN) {
            activeWs.send(JSON.stringify({ type: "ping" }));
            try { chrome.runtime.getPlatformInfo(() => {}); } catch {}
          }
        }, 20000);
        postToPage({ type: "ws_open" });
      };
      activeWs.onmessage = (ev) => {
        try {
          const parsed = JSON.parse(ev.data);
          const sc = parsed?.serverContent;
          if (sc?.interrupted) {
            chrome.runtime.sendMessage({ target: "offscreen", type: "flush_audio" }).catch(() => {});
          }
          const parts = sc?.modelTurn?.parts || [];
          for (const part of parts) {
            if (part?.inlineData?.data && String(part?.inlineData?.mimeType || "").startsWith("audio/pcm")) {
              chrome.runtime.sendMessage({ target: "offscreen", type: "play_pcm24", data: part.inlineData.data }).catch(() => {});
            }
          }
        } catch {}
        postToPage({ type: "ws_message", data: ev.data });
      };
      activeWs.onerror = () => postToPage({ type: "ws_error", error: "WebSocket transport error" });
      activeWs.onclose = (ev) => {
        stopWsKeepalive();
        chrome.runtime.sendMessage({ target: "offscreen", type: "stop_audio" }).catch(() => {});
        const isManual = manualDisconnect;
        manualDisconnect = false;
        postToPage({ type: "ws_close", code: ev.code, clean: ev.wasClean, reason: ev.reason || "", manualDisconnect: isManual });
        activeWs = null;
      };
    } else if (msg.type === "ws_send") {
      if (activeWs && activeWs.readyState === WebSocket.OPEN) {
        activeWs.send(msg.data);
      }
    } else if (msg.type === "ws_close") {
      manualDisconnect = true;
      stopWsKeepalive();
      chrome.runtime.sendMessage({ target: "offscreen", type: "stop_audio" }).catch(() => {});
      if (activeWs) {
        activeWs.close(1000, "manual_disconnect");
        activeWs = null;
      }
    }
  });

  port.onDisconnect.addListener(() => {
    if (activePort === port) {
      activePort = null;
      stopWsKeepalive();
      chrome.runtime.sendMessage({ target: "offscreen", type: "stop_audio" }).catch(() => {});
      if (activeWs) {
        try {
          activeWs.close(1000, "Page unloaded");
        } catch {}
        activeWs = null;
      }
    }
  });
});
