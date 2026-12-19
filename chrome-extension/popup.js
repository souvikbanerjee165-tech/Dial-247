const backendInput = document.getElementById('backendUrl');
const tenantInput = document.getElementById('tenantId');
const keyInput = document.getElementById('staffApiKey');
const modeSelect = document.getElementById('defaultMode');
const quickPhone = document.getElementById('quickPhone');
const statusEl = document.getElementById('status');

chrome.storage.local.get(['backendUrl', 'tenantId', 'staffApiKey', 'defaultMode'], (res) => {
  if (res.backendUrl) backendInput.value = res.backendUrl;
  if (res.tenantId) tenantInput.value = res.tenantId;
  if (res.staffApiKey) keyInput.value = res.staffApiKey;
  if (res.defaultMode) modeSelect.value = res.defaultMode;
});

document.getElementById('saveBtn').addEventListener('click', () => {
  chrome.storage.local.set(
    {
      backendUrl: backendInput.value.trim() || 'http://localhost:4000',
      tenantId: tenantInput.value.trim() || 'dial247-default',
      staffApiKey: keyInput.value.trim(),
      defaultMode: modeSelect.value,
    },
    () => {
      statusEl.textContent = 'Settings saved.';
    }
  );
});

document.getElementById('dialBtn').addEventListener('click', () => {
  const phone = quickPhone.value.trim();
  if (!phone) return;
  statusEl.textContent = `Dialing ${phone}...`;
  chrome.runtime.sendMessage(
    { type: 'DIAL247_PLACE_CALL', phone, contactName: 'Popup Quick Dial' },
    (resp) => {
      statusEl.textContent = resp?.ok
        ? `Ringing ${resp?.data?.call?.toNumber || phone}`
        : `Error: ${resp?.data?.message || 'Check backend & API key'}`;
    }
  );
});
