const btn = document.getElementById("grant-btn");
const statusEl = document.getElementById("status");

async function requestMic() {
  btn.disabled = true;
  statusEl.textContent = "Requesting microphone permission...";
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    stream.getTracks().forEach((t) => t.stop());
    statusEl.textContent = "Microphone permission granted! Returning to Google Meet...";
    statusEl.style.color = "#10b981";
    chrome.runtime.sendMessage({ type: "KIP_EXT_MIC_GRANTED" });
    setTimeout(() => window.close(), 900);
  } catch (err) {
    btn.disabled = false;
    statusEl.textContent = `Permission failed: ${err?.message || err}. Allow microphone in Chrome site settings and try again.`;
    statusEl.style.color = "#f87171";
  }
}

btn.onclick = () => void requestMic();
void requestMic();
