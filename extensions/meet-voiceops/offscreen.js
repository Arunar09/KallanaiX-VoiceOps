// MV3 Offscreen document: captures Meet tab audio (16kHz PCM) and plays Gemini Live 24kHz PCM responses.

let mediaStream = null;
let audioCtx = null;
let sourceNode = null;
let mixNode = null;
let workletNode = null;
let micMixStream = null;
let micMixSource = null;
let micMixDesired = false;

let playCtx = null;
let nextPlayTime = 0;
let activeSources = [];

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function base64ToInt16(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Int16Array(bytes.buffer);
}

function flushPlaybackQueue() {
  for (const src of activeSources) {
    try { src.stop(); } catch {}
  }
  activeSources = [];
  nextPlayTime = playCtx ? playCtx.currentTime : 0;
}

function schedulePcm24Playback(b64) {
  if (!playCtx) {
    playCtx = new AudioContext({ sampleRate: 24000 });
  }
  if (playCtx.state === "suspended") {
    void playCtx.resume();
  }
  const int16 = base64ToInt16(b64);
  if (!int16.length) return;
  const float32 = new Float32Array(int16.length);
  for (let i = 0; i < int16.length; i++) {
    float32[i] = int16[i] / 0x8000;
  }
  const buf = playCtx.createBuffer(1, float32.length, 24000);
  buf.getChannelData(0).set(float32);
  const src = playCtx.createBufferSource();
  src.buffer = buf;
  src.connect(playCtx.destination);
  const now = playCtx.currentTime;
  const startAt = Math.max(now, nextPlayTime);
  src.start(startAt);
  nextPlayTime = startAt + buf.duration;
  activeSources.push(src);
  src.onended = () => {
    activeSources = activeSources.filter((s) => s !== src);
  };
}

function stopMicMix() {
  try { micMixSource?.disconnect(); } catch {}
  try { micMixStream?.getTracks().forEach((t) => t.stop()); } catch {}
  micMixSource = null;
  micMixStream = null;
}

async function attachMicMix() {
  if (!audioCtx || !mixNode) return { ok: true, deferred: true };
  stopMicMix();
  try {
    micMixStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      video: false,
    });
    micMixSource = audioCtx.createMediaStreamSource(micMixStream);
    // Mix mic into worklet only (never audioCtx.destination) to avoid local echo
    micMixSource.connect(mixNode);
    return { ok: true };
  } catch (err) {
    stopMicMix();
    return { ok: false, error: String(err?.name || err?.message || err) };
  }
}

function stopCapture() {
  stopMicMix();
  try { workletNode?.disconnect(); } catch {}
  try { mixNode?.disconnect(); } catch {}
  try { sourceNode?.disconnect(); } catch {}
  try { audioCtx?.close(); } catch {}
  try { mediaStream?.getTracks().forEach((t) => t.stop()); } catch {}
  workletNode = null;
  mixNode = null;
  sourceNode = null;
  audioCtx = null;
  mediaStream = null;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target !== "offscreen") return false;

  if (msg.type === "play_pcm24" && msg.data) {
    schedulePcm24Playback(msg.data);
    return false;
  }

  if (msg.type === "flush_audio") {
    flushPlaybackQueue();
    return false;
  }

  if (msg.type === "set_mic_mix") {
    micMixDesired = Boolean(msg.enabled);
    if (!micMixDesired) {
      stopMicMix();
      sendResponse({ ok: true });
      return false;
    }
    attachMicMix().then((r) => sendResponse(r));
    return true;
  }

  if (msg.type === "stop_audio") {
    micMixDesired = false;
    stopCapture();
    flushPlaybackQueue();
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === "start_audio" && msg.streamId) {
    if (typeof msg.micMix === "boolean") micMixDesired = msg.micMix;
    stopCapture();
    navigator.mediaDevices
      .getUserMedia({
        audio: {
          mandatory: {
            chromeMediaSource: "tab",
            chromeMediaSourceId: msg.streamId,
          },
        },
        video: false,
      })
      .then(async (stream) => {
        mediaStream = stream;
        audioCtx = new AudioContext();
        if (audioCtx.state === "suspended") {
          await audioCtx.resume();
        }
        await audioCtx.audioWorklet.addModule("pcm-worklet.js");
        sourceNode = audioCtx.createMediaStreamSource(stream);
        sourceNode.connect(audioCtx.destination);
        mixNode = audioCtx.createGain();
        mixNode.gain.value = 1.0;
        workletNode = new AudioWorkletNode(audioCtx, "pcm-16k-processor");
        workletNode.port.onmessage = (e) => {
          const b64 = arrayBufferToBase64(e.data);
          chrome.runtime.sendMessage({ type: "audio_pcm", data: b64 });
        };
        sourceNode.connect(mixNode);
        mixNode.connect(workletNode);
        if (micMixDesired) {
          const mixRes = await attachMicMix();
          sendResponse({ ok: true, micMix: mixRes.ok, micError: mixRes.error || "" });
        } else {
          sendResponse({ ok: true, micMix: false });
        }
      })
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  return false;
});
