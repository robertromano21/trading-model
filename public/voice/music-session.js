import { mountAudioPanel } from "./audio-panel.js";

const frame = document.getElementById("trading-dashboard");
const controls = document.getElementById("music-controls");
const player = mountAudioPanel(controls, { persistent: true, voiceSettings: () => frame.contentDocument?.defaultView.TradingAlerts });
let slot, commandBox;
function positionControls() {
  const rect = commandBox?.getBoundingClientRect();
  controls.hidden = !rect?.width || slot.hidden || slot.ownerDocument !== frame.contentDocument;
  if (controls.hidden) return;
  controls.style.left = `${rect.left}px`;
  controls.style.width = `${rect.width}px`;
  controls.style.bottom = `${window.innerHeight - rect.top + 7}px`;
}
const sizes = new ResizeObserver(positionControls);
window.addEventListener("resize", positionControls);
controls.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  const toggle = commandBox?.querySelector(".tmc-audio-toggle");
  toggle?.click();
  toggle?.focus();
});
window.TradingMusicSession = {
  attach(next) {
    if (next.ownerDocument !== frame.contentDocument) return;
    sizes.disconnect();
    slot = next;
    slot.style.display = "none";
    slot.replaceChildren();
    commandBox = next.closest(".tmc-box");
    if (commandBox) sizes.observe(commandBox);
    player.syncVoice();
    positionControls();
  },
  setVisible(visible) {
    positionControls();
    if (visible && !controls.hidden) {
      player.syncVoice();
      controls.focus({ preventScroll: true });
    }
  },
  gesture: player.gesture,
};

function syncPage() {
  const child = frame.contentWindow;
  try {
    const url = new URL(child.location.href);
    if (url.origin !== location.origin) return;
    url.searchParams.set("audio", "continuous");
    if (url.href !== location.href) history.replaceState(history.state, "", url);
    document.title = child.document.title || "Trading Model";
    child.addEventListener("hashchange", syncPage);
  } catch { /* keep the dashboard address if the child navigates away */ }
}
frame.addEventListener("load", () => { syncPage(); positionControls(); });
const page = new URL(location.href);
if (page.pathname === "/voice/music-session.html") page.pathname = "/";
page.searchParams.delete("audio");
frame.src = page.href;
