(() => {
  const PHONE_REGEX = /(\+91[\s-]?\d{5}[\s-]?\d{5}|\b[6-9]\d{9}\b)/g;
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'TEXTAREA', 'INPUT', 'SELECT', 'CODE', 'PRE', 'BUTTON', 'A']);

  let drawerEl = null;
  let lastPhone = '';

  function ensureDrawer() {
    if (drawerEl) return drawerEl;
    drawerEl = document.createElement('div');
    drawerEl.id = 'dial247-cti-drawer';
    drawerEl.innerHTML = `
      <div class="dial247-drawer-head">
        <strong>Dial247 CTI</strong>
        <button id="dial247-drawer-close" type="button">×</button>
      </div>
      <div id="dial247-drawer-body">Ready to dial from CRM.</div>
      <div class="dial247-drawer-actions">
        <button id="dial247-drawer-wa" type="button">Send WhatsApp Follow-up</button>
      </div>
    `;
    document.body.appendChild(drawerEl);

    drawerEl.querySelector('#dial247-drawer-close').addEventListener('click', () => {
      drawerEl.classList.remove('open');
    });
    drawerEl.querySelector('#dial247-drawer-wa').addEventListener('click', () => {
      if (!lastPhone) return;
      const body = drawerEl.querySelector('#dial247-drawer-body');
      body.textContent = `Sending WhatsApp to ${lastPhone}...`;
      chrome.runtime.sendMessage(
        { type: 'DIAL247_SEND_WHATSAPP', phone: lastPhone, contactName: document.title },
        (resp) => {
          body.textContent = resp?.ok
            ? `WhatsApp queued/sent to ${lastPhone}`
            : `WhatsApp error: ${resp?.data?.message || 'Check backend & API key'}`;
        }
      );
    });
    return drawerEl;
  }

  function showDrawerStatus(phone, text) {
    lastPhone = phone;
    const d = ensureDrawer();
    d.querySelector('#dial247-drawer-body').textContent = text;
    d.classList.add('open');
  }

  function triggerCall(phone) {
    showDrawerStatus(phone, `Dialing ${phone} via Dial247...`);
    chrome.runtime.sendMessage(
      { type: 'DIAL247_PLACE_CALL', phone, contactName: document.title },
      (resp) => {
        if (resp?.ok) {
          const status = resp?.data?.call?.status || 'ringing';
          showDrawerStatus(phone, `Connected: ${phone} (${status})`);
        } else {
          showDrawerStatus(phone, `Call failed: ${resp?.data?.message || 'Check API key in popup'}`);
        }
      }
    );
  }

  function injectButtons(root) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const matches = [];
    let node;
    while ((node = walker.nextNode())) {
      const parent = node.parentElement;
      if (!parent || SKIP_TAGS.has(parent.tagName) || parent.closest('#dial247-cti-drawer') || parent.dataset.dial247Scanned) {
        continue;
      }
      if (PHONE_REGEX.test(node.nodeValue || '')) {
        matches.push(node);
      }
      PHONE_REGEX.lastIndex = 0;
    }

    for (const textNode of matches.slice(0, 60)) {
      const parent = textNode.parentElement;
      if (!parent) continue;
      parent.dataset.dial247Scanned = '1';
      const val = textNode.nodeValue || '';
      const found = val.match(PHONE_REGEX);
      if (!found) continue;

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'dial247-inline-btn';
      btn.title = `Call ${found[0]} with Dial247`;
      btn.textContent = '📞 Dial247';
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        triggerCall(found[0]);
      });
      parent.appendChild(btn);
    }
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === 'DIAL247_CALL_RESULT') {
      const ok = msg.res?.ok;
      showDrawerStatus(
        msg.phone,
        ok ? `Dialing ${msg.phone} (${msg.res?.data?.call?.status || 'ringing'})` : `Error: ${msg.res?.data?.message || 'Auth required'}`
      );
    } else if (msg?.type === 'DIAL247_INBOUND_POP') {
      showDrawerStatus(msg.phone, `Incoming call from ${msg.phone} — AI receptionist connected.`);
    }
  });

  injectButtons(document.body);

  // Watch dynamically loaded SPA rows in Zoho CRM, LeadSquared, Salesforce, and HubSpot
  let scanTimer = null;
  const observer = new MutationObserver((mutations) => {
    const relevant = mutations.some((m) => m.addedNodes && m.addedNodes.length > 0);
    if (!relevant || scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      injectButtons(document.body);
    }, 600);
  });
  observer.observe(document.body, { childList: true, subtree: true });
})();
