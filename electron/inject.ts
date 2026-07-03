import { ipcRenderer } from 'electron';

console.log('[VideoDownloader] Inject script loaded');

function injectButton() {
  if (document.getElementById('vd-floating-button')) return;
  if (!document.body) return;

  console.log('[VideoDownloader] Injecting floating button');

  // Inject Keyframes for the pulse animation if not already injected
  if (!document.getElementById('vd-animations')) {
    const style = document.createElement('style');
    style.id = 'vd-animations';
    style.innerHTML = `
      @keyframes vd-pulse-glow {
        0%, 100% { box-shadow: 0 0 20px 0px rgba(139, 92, 246, 0.4); transform: scale(1); }
        50% { box-shadow: 0 0 35px 5px rgba(59, 130, 246, 0.7); transform: scale(1.02); }
      }
      #vd-floating-button {
        animation: vd-pulse-glow 3s infinite ease-in-out;
      }
      #vd-floating-button:hover {
        animation: none;
        transform: scale(1.1) !important;
        box-shadow: 0 0 40px 10px rgba(59, 130, 246, 0.8) !important;
      }
    `;
    document.head.appendChild(style);
  }

  const btn = document.createElement('div');
  btn.id = 'vd-floating-button';
  btn.style.position = 'fixed';
  btn.style.bottom = '50px';
  btn.style.right = '50px';
  btn.style.width = '60px';
  btn.style.height = '60px';
  btn.style.borderRadius = '30px';
  btn.style.background = 'linear-gradient(135deg, #3B82F6 0%, #8B5CF6 100%)';
  btn.style.color = 'white';
  btn.style.display = 'flex';
  btn.style.justifyContent = 'center';
  btn.style.alignItems = 'center';
  btn.style.cursor = 'pointer';
  btn.style.zIndex = '2147483647'; // Max z-index
  btn.style.transition = 'all 0.3s cubic-bezier(0.34, 1.56, 0.64, 1)';

  // Icon
  btn.innerHTML = `
    <svg style="width: 28px; height: 28px;" fill="none" stroke="currentColor" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
      <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-3 3m0 0l-3-3m3 3V4" />
    </svg>
  `;

  btn.addEventListener('click', () => {
    // Tell the main process that the user clicked the download button
    ipcRenderer.send('trigger-download-menu', window.location.href);
  });

  document.body.appendChild(btn);
}

// Try injecting immediately and also observe DOM changes
if (document.readyState === 'complete' || document.readyState === 'interactive') {
  injectButton();
} else {
  window.addEventListener('DOMContentLoaded', injectButton);
}

// Some sites like Bilibili wipe the body after load. Re-inject on DOM
// mutations (debounced) instead of polling forever on a fixed interval.
let reinjectTimer: ReturnType<typeof setTimeout> | undefined;
const observer = new MutationObserver(() => {
  if (document.getElementById('vd-floating-button')) return;
  clearTimeout(reinjectTimer);
  reinjectTimer = setTimeout(injectButton, 300);
});
observer.observe(document.documentElement, { childList: true, subtree: true });
