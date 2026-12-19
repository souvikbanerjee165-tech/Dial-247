(function () {
  // Prevent duplicate injection
  if (window.__DENTAL_DESK_WIDGET_INITIALIZED__) return;
  window.__DENTAL_DESK_WIDGET_INITIALIZED__ = true;

  // 1. Helpers for DOM XSS prevention
  function escapeHtml(str) {
    if (typeof str !== 'string') return '';
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function sanitizeUrl(url) {
    if (!url || typeof url !== 'string') return '/images/dentist_doctor.jpg';
    var trimmed = url.trim();
    if (trimmed.startsWith('/') || trimmed.startsWith('https://') || trimmed.startsWith('http://')) {
      return escapeHtml(trimmed);
    }
    return '/images/dentist_doctor.jpg';
  }

  // 2. Parse configuration from script tag
  var currentScript = document.currentScript || (function() {
    var scripts = document.getElementsByTagName('script');
    return scripts[scripts.length - 1];
  })();

  var rawClinicName = currentScript?.getAttribute('data-clinic') || 'St. James Dental Practice';
  var rawPrimaryColor = currentScript?.getAttribute('data-color') || '#0284c7';
  var rawApiUrl = currentScript?.getAttribute('data-api') || window.location.origin;

  var config = {
    clinicName: escapeHtml(rawClinicName),
    rawClinicName: rawClinicName,
    apiUrl: sanitizeUrl(rawApiUrl),
    primaryColor: /^#[0-9a-fA-F]{3,8}$/.test(rawPrimaryColor) ? rawPrimaryColor : '#0284c7',
    doctorName: escapeHtml(currentScript?.getAttribute('data-doctor') || 'Dr. Sarah Jensen'),
    avatarUrl: sanitizeUrl(currentScript?.getAttribute('data-avatar') || '/images/dentist_doctor.jpg'),
  };

  // 3. Inject Widget Styles
  var style = document.createElement('style');
  style.id = 'dental-desk-widget-styles';
  style.textContent = `
    #dd-widget-launcher {
      position: fixed;
      bottom: 24px;
      right: 24px;
      z-index: 999990;
      display: flex;
      align-items: center;
      gap: 12px;
      background: linear-gradient(135deg, ${config.primaryColor}, #0369a1);
      color: #ffffff;
      padding: 10px 18px 10px 12px;
      border-radius: 9999px;
      box-shadow: 0 10px 25px -5px rgba(2, 132, 199, 0.4), 0 8px 10px -6px rgba(2, 132, 199, 0.2);
      cursor: pointer;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
      font-size: 14px;
      font-weight: 600;
      transition: all 0.25s cubic-bezier(0.4, 0, 0.2, 1);
      border: 1px solid rgba(255, 255, 255, 0.25);
    }
    #dd-widget-launcher:hover {
      transform: translateY(-2px) scale(1.02);
      box-shadow: 0 16px 30px -5px rgba(2, 132, 199, 0.5);
    }
    #dd-widget-launcher img {
      width: 36px;
      height: 36px;
      border-radius: 9999px;
      object-fit: cover;
      border: 2px solid #ffffff;
    }
    #dd-widget-launcher .dd-pulse-dot {
      position: absolute;
      top: 8px;
      left: 36px;
      width: 10px;
      height: 10px;
      background-color: #10b981;
      border: 2px solid #ffffff;
      border-radius: 9999px;
    }
    #dd-widget-window {
      position: fixed;
      bottom: 84px;
      right: 24px;
      width: 380px;
      max-width: calc(100vw - 32px);
      height: 560px;
      max-height: calc(100vh - 110px);
      background: #ffffff;
      border-radius: 20px;
      box-shadow: 0 20px 40px -10px rgba(0, 0, 0, 0.25), 0 0 0 1px rgba(0, 0, 0, 0.05);
      z-index: 999991;
      display: none;
      flex-direction: column;
      overflow: hidden;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
      animation: ddSlideIn 0.3s ease-out forwards;
    }
    @keyframes ddSlideIn {
      from { opacity: 0; transform: translateY(16px) scale(0.96); }
      to { opacity: 1; transform: translateY(0) scale(1); }
    }
    .dd-header {
      background: linear-gradient(135deg, ${config.primaryColor}, #075985);
      color: #ffffff;
      padding: 16px;
      display: flex;
      align-items: center;
      justify-content: space-between;
    }
    .dd-header-left {
      display: flex;
      align-items: center;
      gap: 12px;
    }
    .dd-header img {
      width: 42px;
      height: 42px;
      border-radius: 9999px;
      object-fit: cover;
      border: 2px solid #ffffff;
    }
    .dd-header-title {
      font-size: 14px;
      font-weight: 700;
      line-height: 1.2;
    }
    .dd-header-status {
      font-size: 11px;
      opacity: 0.9;
      display: flex;
      align-items: center;
      gap: 5px;
      margin-top: 2px;
    }
    .dd-status-green {
      width: 6px;
      height: 6px;
      background: #10b981;
      border-radius: 9999px;
    }
    .dd-close-btn {
      background: rgba(255, 255, 255, 0.15);
      border: none;
      color: #ffffff;
      width: 28px;
      height: 28px;
      border-radius: 9999px;
      cursor: pointer;
      font-size: 16px;
      display: flex;
      align-items: center;
      justify-content: center;
      transition: background 0.15s;
    }
    .dd-close-btn:hover {
      background: rgba(255, 255, 255, 0.3);
    }
    .dd-messages {
      flex: 1;
      overflow-y: auto;
      padding: 16px;
      background: #f8fafc;
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .dd-msg {
      max-width: 82%;
      padding: 10px 14px;
      border-radius: 14px;
      font-size: 13.5px;
      line-height: 1.45;
      word-break: break-word;
    }
    .dd-msg-ai {
      background: #ffffff;
      color: #1e293b;
      align-self: flex-start;
      border: 1px solid #e2e8f0;
      border-bottom-left-radius: 4px;
    }
    .dd-msg-user {
      background: ${config.primaryColor};
      color: #ffffff;
      align-self: flex-end;
      border-bottom-right-radius: 4px;
    }
    .dd-chips {
      padding: 8px 12px;
      background: #ffffff;
      border-top: 1px solid #f1f5f9;
      display: flex;
      gap: 6px;
      overflow-x: auto;
      scrollbar-width: none;
    }
    .dd-chips::-webkit-scrollbar { display: none; }
    .dd-chip {
      background: #f1f5f9;
      border: 1px solid #e2e8f0;
      color: #334155;
      padding: 6px 10px;
      border-radius: 9999px;
      font-size: 11.5px;
      font-weight: 500;
      white-space: nowrap;
      cursor: pointer;
      transition: all 0.15s;
    }
    .dd-chip:hover {
      background: #e0f2fe;
      color: #0369a1;
      border-color: #bae6fd;
    }
    .dd-input-bar {
      padding: 12px;
      background: #ffffff;
      border-top: 1px solid #e2e8f0;
      display: flex;
      gap: 8px;
    }
    .dd-input {
      flex: 1;
      border: 1px solid #cbd5e1;
      border-radius: 9999px;
      padding: 9px 16px;
      font-size: 13.5px;
      outline: none;
    }
    .dd-input:focus {
      border-color: ${config.primaryColor};
      box-shadow: 0 0 0 2px rgba(2, 132, 199, 0.2);
    }
    .dd-send-btn {
      background: ${config.primaryColor};
      border: none;
      color: #ffffff;
      width: 36px;
      height: 36px;
      border-radius: 9999px;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      transition: background 0.15s;
    }
    .dd-send-btn:hover {
      opacity: 0.9;
    }
    .dd-typing {
      display: flex;
      gap: 4px;
      padding: 10px 14px;
      background: #ffffff;
      border: 1px solid #e2e8f0;
      border-radius: 14px;
      align-self: flex-start;
      width: fit-content;
    }
    .dd-dot {
      width: 6px;
      height: 6px;
      background: #94a3b8;
      border-radius: 50%;
      animation: ddBounce 1.2s infinite ease-in-out;
    }
    .dd-dot:nth-child(2) { animation-delay: 0.2s; }
    .dd-dot:nth-child(3) { animation-delay: 0.4s; }
    @keyframes ddBounce {
      0%, 80%, 100% { transform: translateY(0); }
      40% { transform: translateY(-5px); }
    }
  `;
  document.head.appendChild(style);

  // 3. Inject Pure DOM HTML Structure (Zero innerHTML)
  var widgetContainer = document.createElement('div');
  widgetContainer.id = 'dental-desk-widget-root';

  // Launcher Pill
  var launcher = document.createElement('div');
  launcher.id = 'dd-widget-launcher';

  var launcherImg = document.createElement('img');
  launcherImg.src = config.avatarUrl;
  launcherImg.alt = config.doctorName;
  launcherImg.addEventListener('error', function () {
    this.src = 'https://images.unsplash.com/photo-1559839734-2b71ea197ec2?w=100&auto=format&fit=crop&q=80';
  });
  launcher.appendChild(launcherImg);

  var pulseDot = document.createElement('span');
  pulseDot.className = 'dd-pulse-dot';
  launcher.appendChild(pulseDot);

  var launcherTextDiv = document.createElement('div');
  var launcherTitle = document.createElement('div');
  launcherTitle.textContent = 'Chat with Reception';
  launcherTextDiv.appendChild(launcherTitle);
  var launcherSubtitle = document.createElement('div');
  launcherSubtitle.style.fontSize = '10.5px';
  launcherSubtitle.style.opacity = '0.9';
  launcherSubtitle.style.fontWeight = 'normal';
  launcherSubtitle.textContent = 'Online 24/7 • Instant Booking';
  launcherTextDiv.appendChild(launcherSubtitle);
  launcher.appendChild(launcherTextDiv);
  widgetContainer.appendChild(launcher);

  // Chat Window
  var chatWindow = document.createElement('div');
  chatWindow.id = 'dd-widget-window';

  // Header
  var header = document.createElement('div');
  header.className = 'dd-header';

  var headerLeft = document.createElement('div');
  headerLeft.className = 'dd-header-left';
  var headerImg = document.createElement('img');
  headerImg.src = config.avatarUrl;
  headerImg.alt = config.doctorName;
  headerImg.addEventListener('error', function () {
    this.src = 'https://images.unsplash.com/photo-1559839734-2b71ea197ec2?w=100&auto=format&fit=crop&q=80';
  });
  headerLeft.appendChild(headerImg);

  var headerInfo = document.createElement('div');
  var headerTitle = document.createElement('div');
  headerTitle.className = 'dd-header-title';
  headerTitle.textContent = config.rawClinicName;
  headerInfo.appendChild(headerTitle);

  var headerStatus = document.createElement('div');
  headerStatus.className = 'dd-header-status';
  var statusDot = document.createElement('span');
  statusDot.className = 'dd-status-green';
  headerStatus.appendChild(statusDot);
  var statusText = document.createElement('span');
  statusText.textContent = config.doctorName + ' (AI Front Desk)';
  headerStatus.appendChild(statusText);
  headerInfo.appendChild(headerStatus);
  headerLeft.appendChild(headerInfo);
  header.appendChild(headerLeft);

  var closeBtn = document.createElement('button');
  closeBtn.className = 'dd-close-btn';
  closeBtn.id = 'dd-widget-close';
  closeBtn.textContent = '×';
  header.appendChild(closeBtn);
  chatWindow.appendChild(header);

  // Messages Area
  var messagesBox = document.createElement('div');
  messagesBox.className = 'dd-messages';
  messagesBox.id = 'dd-widget-messages';

  var welcomeMsg = document.createElement('div');
  welcomeMsg.className = 'dd-msg dd-msg-ai';
  welcomeMsg.appendChild(document.createTextNode('Hello! Welcome to '));
  var clinicStrong = document.createElement('strong');
  clinicStrong.textContent = config.rawClinicName;
  welcomeMsg.appendChild(clinicStrong);
  welcomeMsg.appendChild(document.createTextNode(". I'm " + config.doctorName + "'s AI Front Desk assistant."));
  welcomeMsg.appendChild(document.createElement('br'));
  welcomeMsg.appendChild(document.createElement('br'));
  welcomeMsg.appendChild(document.createTextNode('Are you experiencing any dental pain, or would you like to inquire about teeth whitening, veneers, or booking an appointment?'));
  messagesBox.appendChild(welcomeMsg);
  chatWindow.appendChild(messagesBox);

  // Quick Triage Chips
  var chipsContainer = document.createElement('div');
  chipsContainer.className = 'dd-chips';
  chipsContainer.id = 'dd-widget-chips';

  var chipData = [
    { text: '🚨 I have severe tooth pain and need an urgent emergency slot', label: '🚨 Urgent Tooth Pain' },
    { text: '💎 How much is Laser Teeth Whitening?', label: '💎 Whitening (£395)' },
    { text: '🦷 Tell me about Dental Implants and finance options', label: '🦷 Implants (£2,800)' },
    { text: "📅 I'd like to book a routine examination and 3D scan", label: '📅 Book Exam (£95)' },
  ];
  for (var c = 0; c < chipData.length; c++) {
    var chipBtn = document.createElement('button');
    chipBtn.className = 'dd-chip';
    chipBtn.setAttribute('data-text', chipData[c].text);
    chipBtn.textContent = chipData[c].label;
    chipsContainer.appendChild(chipBtn);
  }
  chatWindow.appendChild(chipsContainer);

  // Input Bar
  var inputBar = document.createElement('div');
  inputBar.className = 'dd-input-bar';

  var inputField = document.createElement('input');
  inputField.type = 'text';
  inputField.className = 'dd-input';
  inputField.id = 'dd-widget-input';
  inputField.placeholder = 'Type your message or symptom...';
  inputBar.appendChild(inputField);

  var sendBtn = document.createElement('button');
  sendBtn.className = 'dd-send-btn';
  sendBtn.id = 'dd-widget-send';

  var svgNs = 'http://www.w3.org/2000/svg';
  var sendSvg = document.createElementNS(svgNs, 'svg');
  sendSvg.setAttribute('width', '16');
  sendSvg.setAttribute('height', '16');
  sendSvg.setAttribute('viewBox', '0 0 24 24');
  sendSvg.setAttribute('fill', 'none');
  sendSvg.setAttribute('stroke', 'currentColor');
  sendSvg.setAttribute('stroke-width', '2');
  sendSvg.setAttribute('stroke-linecap', 'round');
  sendSvg.setAttribute('stroke-linejoin', 'round');

  var lineElem = document.createElementNS(svgNs, 'line');
  lineElem.setAttribute('x1', '22');
  lineElem.setAttribute('y1', '2');
  lineElem.setAttribute('x2', '11');
  lineElem.setAttribute('y2', '13');
  sendSvg.appendChild(lineElem);

  var polygonElem = document.createElementNS(svgNs, 'polygon');
  polygonElem.setAttribute('points', '22 2 15 22 11 13 2 9 22 2');
  sendSvg.appendChild(polygonElem);
  sendBtn.appendChild(sendSvg);
  inputBar.appendChild(sendBtn);
  chatWindow.appendChild(inputBar);

  widgetContainer.appendChild(chatWindow);
  document.body.appendChild(widgetContainer);

  // 4. Widget Logic & Event Handlers
  var isOpen = false;
  var sessionId = 'web_' + Math.random().toString(36).substring(2, 10);
  var history = [];

  function toggleWidget() {
    isOpen = !isOpen;
    chatWindow.style.display = isOpen ? 'flex' : 'none';
    launcher.style.display = isOpen ? 'none' : 'flex';
    if (isOpen) {
      inputField.focus();
      scrollToBottom();
    }
  }

  function scrollToBottom() {
    messagesBox.scrollTop = messagesBox.scrollHeight;
  }

  launcher.addEventListener('click', toggleWidget);
  closeBtn.addEventListener('click', toggleWidget);

  function appendMessage(text, sender) {
    var msgDiv = document.createElement('div');
    msgDiv.className = 'dd-msg dd-msg-' + (sender === 'user' ? 'user' : 'ai');
    var lines = String(text || '').split('\n');
    for (var i = 0; i < lines.length; i++) {
      if (i > 0) {
        msgDiv.appendChild(document.createElement('br'));
      }
      msgDiv.appendChild(document.createTextNode(lines[i]));
    }
    messagesBox.appendChild(msgDiv);
    scrollToBottom();
  }

  function showTypingIndicator() {
    var typingDiv = document.createElement('div');
    typingDiv.id = 'dd-typing-indicator';
    typingDiv.className = 'dd-typing';
    for (var d = 0; d < 3; d++) {
      var dot = document.createElement('span');
      dot.className = 'dd-dot';
      typingDiv.appendChild(dot);
    }
  }

  function removeTypingIndicator() {
    var indicator = document.getElementById('dd-typing-indicator');
    if (indicator) indicator.remove();
  }

  async function handleSendMessage(customText) {
    var text = (customText || inputField.value || '').trim();
    if (!text) return;

    appendMessage(text, 'user');
    if (!customText) inputField.value = '';
    showTypingIndicator();

    try {
      var res = await fetch(config.apiUrl + '/api/v1/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: text,
          sessionId: sessionId,
          businessName: config.clinicName,
          businessIndustry: 'Dental Clinic',
        }),
      });

      var data = await res.json();
      removeTypingIndicator();

      if (data && data.reply) {
        appendMessage(data.reply, 'ai');
      } else if (data && data.message) {
        appendMessage(data.message, 'ai');
      } else {
        appendMessage("Thank you for your message. Dr. Jensen's desk is reviewing your inquiry. Please feel free to provide your phone number so we can confirm your slot!", 'ai');
      }
    } catch (err) {
      removeTypingIndicator();
      appendMessage("Thank you for reaching out! We have priority slots open with Dr. Jensen. Please call us directly or leave your number here.", 'ai');
    }
  }

  sendBtn.addEventListener('click', function() { handleSendMessage(); });
  inputField.addEventListener('keypress', function (e) {
    if (e.key === 'Enter') handleSendMessage();
  });

  chipsContainer.addEventListener('click', function (e) {
    var btn = e.target.closest('.dd-chip');
    if (btn) {
      var promptText = btn.getAttribute('data-text');
      handleSendMessage(promptText);
    }
  });
})();
