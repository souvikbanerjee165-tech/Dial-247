const DEFAULT_SETTINGS = {
  backendUrl: 'http://localhost:4000',
  staffApiKey: '',
  tenantId: 'dial247-default',
  defaultMode: 'ai',
};

async function getSettings() {
  const stored = await chrome.storage.local.get(['backendUrl', 'staffApiKey', 'tenantId', 'defaultMode']);
  return { ...DEFAULT_SETTINGS, ...stored };
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: 'dial247-call-selection',
    title: 'Call "%s" with Dial247',
    contexts: ['selection'],
  });
});

async function placeDial247Call(phone, contactName, modeOverride) {
  const settings = await getSettings();
  const base = settings.backendUrl.replace(/\/$/, '');
  const headers = { 'Content-Type': 'application/json', 'X-Clinic-Id': settings.tenantId || 'dial247-default' };
  if (settings.staffApiKey) {
    headers['X-Staff-Key'] = settings.staffApiKey;
  }

  const resp = await fetch(`${base}/api/v1/cti/dial`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      toNumber: phone,
      contactName: contactName || 'CRM Contact',
      mode: modeOverride || settings.defaultMode || 'ai',
      crmProvider: 'chrome_extension',
    }),
  });
  const data = await resp.json().catch(() => ({}));
  return { ok: resp.ok, status: resp.status, data };
}

async function sendDial247WhatsApp(phone, contactName, summary) {
  const settings = await getSettings();
  const base = settings.backendUrl.replace(/\/$/, '');
  const headers = { 'Content-Type': 'application/json', 'X-Clinic-Id': settings.tenantId || 'dial247-default' };
  if (settings.staffApiKey) {
    headers['X-Staff-Key'] = settings.staffApiKey;
  }

  const resp = await fetch(`${base}/api/v1/cti/whatsapp-followup`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      phone,
      contactName: contactName || 'Customer',
      summary: summary || 'Following up from our call via Dial247.',
    }),
  });
  const data = await resp.json().catch(() => ({}));
  return { ok: resp.ok, status: resp.status, data };
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === 'dial247-call-selection' && info.selectionText) {
    const res = await placeDial247Call(info.selectionText.trim(), tab?.title || 'Selected Lead');
    if (tab?.id) {
      chrome.tabs.sendMessage(tab.id, { type: 'DIAL247_CALL_RESULT', phone: info.selectionText.trim(), res }).catch(() => {});
    }
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === 'DIAL247_PLACE_CALL') {
    placeDial247Call(message.phone, message.contactName, message.mode)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, data: { message: err?.message || 'Network error' } }));
    return true;
  }

  if (message?.type === 'DIAL247_SEND_WHATSAPP') {
    sendDial247WhatsApp(message.phone, message.contactName, message.summary)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, data: { message: err?.message || 'Network error' } }));
    return true;
  }

  return false;
});

// Optional live inbound screen-pop WebSocket using short-lived backend WS ticket
let ctiWs = null;

async function connectInboundScreenPopWs() {
  const settings = await getSettings();
  if (!settings.staffApiKey) return;
  const base = settings.backendUrl.replace(/\/$/, '');
  try {
    const resp = await fetch(`${base}/api/v1/cti/ws-ticket`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Staff-Key': settings.staffApiKey,
        'X-Clinic-Id': settings.tenantId || 'dial247-default',
      },
    });
    if (!resp.ok) return;
    const data = await resp.json();
    if (!data?.wsUrl) return;

    if (ctiWs) {
      try { ctiWs.close(); } catch {}
    }
    ctiWs = new WebSocket(data.wsUrl);
    ctiWs.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg?.type === 'call.inbound_screen_pop' && msg?.data) {
          const caller = msg.data.from_number || 'Unknown caller';
          chrome.notifications?.create({
            type: 'basic',
            iconUrl: 'icons/icon48.png',
            title: 'Dial247 Inbound Call',
            message: `Incoming call from ${caller}`,
          });
          chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
            if (tabs[0]?.id) {
              chrome.tabs.sendMessage(tabs[0].id, {
                type: 'DIAL247_INBOUND_POP',
                phone: caller,
                data: msg.data,
              }).catch(() => {});
            }
          });
        }
      } catch {}
    };
  } catch {}
}

chrome.storage.onChanged.addListener(() => {
  void connectInboundScreenPopWs();
});

void connectInboundScreenPopWs();
