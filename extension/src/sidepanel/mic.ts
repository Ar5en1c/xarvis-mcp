// SPDX-License-Identifier: Apache-2.0
// A side panel can't show Chrome's microphone prompt, so the first permission is asked for in a normal tab.
const state = document.getElementById('micState')!;
async function ask(): Promise<void> {
  try {
    const s = await navigator.mediaDevices.getUserMedia({ audio: true });
    for (const t of s.getTracks()) t.stop();
    state.textContent = 'Allowed. Go back to your page and press the mic in the Xarvis panel.';
  } catch (e) {
    state.textContent = (e as Error).name === 'NotFoundError' ? 'No microphone was found on this computer.' : 'Still blocked. Click the icon left of the address bar, set Microphone to Allow, then press the button again.';
  }
}
document.getElementById('allow')!.addEventListener('click', ask);
