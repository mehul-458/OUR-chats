/* ── app.js — Nexus Secure Realtime Chat ────────────────────────────────── */
'use strict';

const EMOJIS = [
  '😀','😂','😍','🥰','😎','🤩','🥳','😊','😇','🤔','😅','😭','😤','🙄','😴',
  '🤯','🥺','😏','❤️','🔥','✨','💯','👍','👎','🎉','🚀','💡','💪','🙌','👏',
  '🤝','💬','📱','💻','🎵','🌟','🍕','☕','⚡','🌊','💎','🏆'
];

const FORBIDDEN_EXT_RE = /\.(php|phtml|phar|exe|sh|bat|cmd|js|mjs|cjs|html|htm|svg|jsp|asp|aspx|cgi|pl|py|rb|dll|so|msi|scr)(\.|$)/i;
const MAX_ATTACHMENT_BYTES = 1.5 * 1024 * 1024;

// ── State ────────────────────────────────────────────────────────────────────
const state = {
  me: null,
  token: localStorage.getItem('nexus_token'),
  theme: localStorage.getItem('nexus_theme') || 'dark',
  conversations: [],
  users: [],
  notifications: [],
  posts: [],
  stories: [],
  activeConvoId: null,
  messages: {},
  ws: null,
  currentView: 'chats',
  activeTab: 'primary',
  searchQuery: '',
  replyingTo: null,
  pendingAttachment: null,
  infoPanelOpen: true,
  fileFilter: 'all',
  forgotIdentifier: '',
  forgotResetToken: '',
  lockoutTimer: null,
  typingTimer: null,
  isTypingSent: false,
};

// WebRTC Call State
let localStream = null;
let peerConnection = null;
let activeCallConvoId = null;
let pendingIncomingCall = null;
let html5QrcodeScanner = null;
let activeReactMsgId = null;

// ── DOM Helpers ──────────────────────────────────────────────────────────────
const $ = (id) => document.getElementById(id);
const $$ = (sel) => document.querySelectorAll(sel);

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeAttr(str) {
  return escapeHtml(str);
}

function formatTime(ts) {
  const d = new Date(ts);
  const now = new Date();
  const diffDays = Math.floor((now - d) / 86400000);
  if (diffDays === 0) return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (diffDays === 1) return 'Yesterday';
  if (diffDays < 7) return d.toLocaleDateString([], { weekday: 'short' });
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

function formatMsgTime(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function formatDateDivider(ts) {
  const d = new Date(ts);
  const now = new Date();
  const diffDays = Math.floor((now - d) / 86400000);
  if (diffDays === 0) return `Today, ${d.toLocaleDateString([], { day: 'numeric', month: 'long' })}`;
  if (diffDays === 1) return 'Yesterday';
  return d.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' });
}

function colorFromStr(str) {
  const colors = ['#2ea474', '#3b82f6', '#8b5cf6', '#ec4899', '#f59e0b', '#14b8a6', '#6366f1', '#ef4444'];
  let hash = 0;
  const val = String(str || 'user');
  for (let i = 0; i < val.length; i++) hash = val.charCodeAt(i) + ((hash << 5) - hash);
  return colors[Math.abs(hash) % colors.length];
}

function initialsFor(user) {
  return user?.avatar || String(user?.name || 'U').split(' ').filter(Boolean).map((w) => w[0]).join('').slice(0, 2).toUpperCase() || 'U';
}

function avatarHtml(user, size = 'md', extra = '') {
  const color = user?.color || colorFromStr(user?.name || 'User');
  const label = escapeHtml(initialsFor(user));
  const content = user?.photoUrl ? `<img src="${escapeAttr(user.photoUrl)}" alt="">` : label;
  return `<div class="avatar avatar-${size} ${extra}" style="background:${escapeAttr(color)}">${content}</div>`;
}

function setUserAvatar(el, user) {
  if (!el) return;
  el.innerHTML = user?.photoUrl ? `<img src="${escapeAttr(user.photoUrl)}" alt="">` : escapeHtml(initialsFor(user));
  el.style.background = user?.color || colorFromStr(user?.name || 'User');
}

function displayHandle(user) {
  return user?.username ? `@${user.username}` : '';
}

function showToast(title, msg, convoId = null) {
  const tc = $('toast-container');
  const toast = document.createElement('div');
  toast.className = 'toast';
  toast.innerHTML = `
    <div class="avatar avatar-sm" style="background:${escapeAttr(colorFromStr(title))}">${escapeHtml(String(title || 'NX').slice(0, 2).toUpperCase())}</div>
    <div class="toast-body">
      <div class="toast-title">${escapeHtml(title)}</div>
      <div class="toast-msg">${escapeHtml(msg)}</div>
    </div>`;
  toast.onclick = () => {
    if (convoId) openConversation(convoId);
    removeToast(toast);
  };
  tc.appendChild(toast);
  setTimeout(() => removeToast(toast), 4500);
}

function removeToast(el) {
  el.classList.add('removing');
  setTimeout(() => el.remove(), 220);
}

// ── Theme Switcher ───────────────────────────────────────────────────────────
function applyTheme(theme) {
  state.theme = theme === 'light' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', state.theme);
  localStorage.setItem('nexus_theme', state.theme);
}

function toggleTheme() {
  applyTheme(state.theme === 'dark' ? 'light' : 'dark');
}

// ── API Helper ───────────────────────────────────────────────────────────────
async function api(path, options = {}) {
  const headers = {
    ...(options.headers || {}),
    ...(state.token ? { Authorization: `Bearer ${state.token}` } : {}),
  };
  if (options.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
  const res = await fetch(path, { ...options, headers });
  if (res.status === 401) {
    localStorage.removeItem('nexus_token');
    state.token = null;
    if (state.ws) state.ws.close();
    showAuth('Session expired. Please log in again.');
    throw new Error('Unauthorized');
  }
  return res;
}

// ── Auth UI & Security Controls ──────────────────────────────────────────────
function showAuth(message = '') {
  $('auth-screen').classList.remove('hidden');
  document.querySelector('.app').classList.add('hidden');
  showAuthSuccess('');
  if (message) showAuthError(message);
}

function hideAuth() {
  $('auth-screen').classList.add('hidden');
  document.querySelector('.app').classList.remove('hidden');
  showAuthError('');
  showAuthSuccess('');
}

function showAuthError(message) {
  const el = $('auth-error');
  el.textContent = message;
  el.classList.toggle('hidden', !message);
}

function showAuthSuccess(message) {
  const el = $('auth-success');
  el.textContent = message;
  el.classList.toggle('hidden', !message);
}

function setSubmitLoading(btnId, loading, defaultLabel) {
  const btn = $(btnId);
  if (!btn) return;
  btn.disabled = loading;
  const label = btn.querySelector('.btn-label');
  const spinner = btn.querySelector('.btn-spinner');
  if (label && defaultLabel) label.textContent = loading ? 'Verifying...' : defaultLabel;
  if (spinner) spinner.classList.toggle('hidden', !loading);
}

function startLockoutCountdown(seconds) {
  clearInterval(state.lockoutTimer);
  const btn = $('login-submit-btn');
  if (!btn) return;
  let remaining = seconds;
  btn.disabled = true;
  const update = () => {
    if (remaining <= 0) {
      clearInterval(state.lockoutTimer);
      btn.disabled = false;
      btn.querySelector('.btn-label').textContent = 'Log in securely';
      return;
    }
    btn.querySelector('.btn-label').textContent = `Locked (${remaining}s)`;
    remaining -= 1;
  };
  update();
  state.lockoutTimer = setInterval(update, 1000);
}

function evaluatePasswordStrength(pwd) {
  let score = 0;
  if (pwd.length >= 8) score += 1;
  if (/[a-z]/.test(pwd) && /[A-Z]/.test(pwd)) score += 1;
  if (/[0-9]/.test(pwd)) score += 1;
  if (/[^a-zA-Z0-9]/.test(pwd)) score += 1;

  const meter = $('register-strength');
  if (!meter) return;
  const bar = meter.querySelector('.strength-bar span');
  const label = $('register-strength-label');

  const levels = [
    { w: '0%', c: 'var(--red)', t: 'Use 8+ chars with letters & numbers' },
    { w: '25%', c: 'var(--red)', t: 'Weak — add numbers & mixed case' },
    { w: '55%', c: 'var(--yellow)', t: 'Fair — add a symbol for stronger security' },
    { w: '80%', c: 'var(--accent)', t: 'Good — strong password' },
    { w: '100%', c: 'var(--green)', t: 'Excellent — highly secure password' },
  ];
  const lvl = pwd ? levels[Math.max(1, score)] : levels[0];
  bar.style.width = lvl.w;
  bar.style.background = lvl.c;
  label.textContent = lvl.t;
}

async function initPublicConfig() {
  try {
    const cfg = await fetch('/api/config').then((r) => r.json());
    if (cfg.starterAccountsHint) {
      $('auth-starter-hint')?.classList.remove('hidden');
    }
    if (cfg.googleAuthEnabled && cfg.googleClientId) {
      $('google-auth-section')?.classList.remove('hidden');
      const renderGsi = () => {
        if (!window.google?.accounts?.id) return false;
        window.google.accounts.id.initialize({
          client_id: cfg.googleClientId,
          callback: handleGoogleCallback,
        });
        window.google.accounts.id.renderButton($('google-btn-container'), {
          theme: state.theme === 'dark' ? 'filled_black' : 'outline',
          size: 'large',
          width: 360,
          text: 'continue_with',
        });
        return true;
      };
      if (!renderGsi()) {
        const timer = setInterval(() => {
          if (renderGsi()) clearInterval(timer);
        }, 300);
        setTimeout(() => clearInterval(timer), 6000);
      }
    }
  } catch (err) {
    console.warn('Could not load public config:', err.message);
  }
}

async function handleGoogleCallback(response) {
  try {
    await authenticate('/api/auth/google', { credential: response.credential }, null);
  } catch {
    showAuthError('Failed to sign in with Google.');
  }
}
window.handleGoogleCallback = handleGoogleCallback;

function switchAuthTab(tabName) {
  $$('.auth-tab').forEach((t) => t.classList.toggle('active', t.dataset.authTab === tabName));
  $('login-form').classList.toggle('hidden', tabName !== 'login');
  $('register-form').classList.toggle('hidden', tabName !== 'register');
  $('forgot-password-form').classList.toggle('hidden', tabName !== 'forgot');
  showAuthError('');
  showAuthSuccess('');
  if (tabName === 'forgot') showForgotStep(1);
}

function showForgotStep(step) {
  $('forgot-step-1').classList.toggle('hidden', step !== 1);
  $('forgot-step-2').classList.toggle('hidden', step !== 2);
  $('forgot-step-3').classList.toggle('hidden', step !== 3);
}

function setupAuthListeners() {
  if (setupAuthListeners.ready) return;
  setupAuthListeners.ready = true;

  $('auth-theme-toggle').onclick = toggleTheme;

  $$('.auth-tab').forEach((tab) => {
    tab.onclick = () => switchAuthTab(tab.dataset.authTab);
  });

  // Password visibility toggles
  $$('.pwd-toggle').forEach((btn) => {
    btn.onclick = () => {
      const target = $(btn.dataset.togglePwd);
      if (!target) return;
      target.type = target.type === 'password' ? 'text' : 'password';
    };
  });

  $('register-password').addEventListener('input', (e) => evaluatePasswordStrength(e.target.value));

  // Login submit
  $('login-form').onsubmit = async (e) => {
    e.preventDefault();
    const email = $('login-email').value.trim();
    const password = $('login-password').value;
    if (!email || !password) {
      showAuthError('Please enter your email (or username) and password.');
      return;
    }
    await authenticate('/api/auth/login', { email, password }, 'login-submit-btn', 'Log in securely');
  };

  // Register submit
  $('register-form').onsubmit = async (e) => {
    e.preventDefault();
    const name = $('register-name').value.trim();
    const username = $('register-username').value.trim();
    const email = $('register-email').value.trim();
    const phone = $('register-phone').value.trim();
    const password = $('register-password').value;
    if (!name || !username || !email || !password) {
      showAuthError('Please fill in all required fields.');
      return;
    }
    await authenticate(
      '/api/auth/register',
      { name, username, email, phone, password },
      'register-submit-btn',
      'Create account'
    );
  };

  // Forgot Password Step 1: Request OTP
  $('forgot-request-btn').onclick = async () => {
    showAuthError('');
    showAuthSuccess('');
    const identifier = $('forgot-identifier').value.trim();
    if (!identifier) {
      showAuthError('Enter your registered email or 10-digit phone.');
      return;
    }
    const btn = $('forgot-request-btn');
    btn.disabled = true;
    try {
      const res = await fetch('/api/auth/forgot/request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier }),
      });
      const data = await res.json();
      if (!res.ok) {
        showAuthError(data.error || 'Could not send OTP.');
        return;
      }
      state.forgotIdentifier = identifier;
      const devOtpBox = $('forgot-dev-otp');
      if (data.devOtp) {
        devOtpBox.textContent = `Local Dev OTP: ${data.devOtp}`;
        devOtpBox.classList.remove('hidden');
      } else {
        devOtpBox.classList.add('hidden');
      }
      showForgotStep(2);
      showAuthSuccess(data.message || 'Verification code generated.');
    } catch {
      showAuthError('Network error. Please try again.');
    } finally {
      btn.disabled = false;
    }
  };

  // Forgot Password Step 2: Verify OTP
  $('forgot-back-btn').onclick = () => {
    showAuthError('');
    showAuthSuccess('');
    showForgotStep(1);
  };

  $('forgot-verify-btn').onclick = async () => {
    showAuthError('');
    showAuthSuccess('');
    const otp = $('forgot-otp').value.trim();
    if (!/^\d{6}$/.test(otp)) {
      showAuthError('Enter the 6-digit numeric OTP.');
      return;
    }
    const btn = $('forgot-verify-btn');
    btn.disabled = true;
    try {
      const res = await fetch('/api/auth/forgot/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: state.forgotIdentifier, otp }),
      });
      const data = await res.json();
      if (!res.ok) {
        showAuthError(data.error || 'Invalid OTP.');
        return;
      }
      state.forgotResetToken = data.resetToken;
      showForgotStep(3);
      showAuthSuccess('OTP verified! Choose your new password.');
    } catch {
      showAuthError('Network error. Please try again.');
    } finally {
      btn.disabled = false;
    }
  };

  // Forgot Password Step 3: Reset Password
  $('forgot-reset-btn').onclick = async () => {
    showAuthError('');
    showAuthSuccess('');
    const newPassword = $('forgot-new-password').value;
    const confirmPassword = $('forgot-confirm-password').value;
    if (newPassword !== confirmPassword) {
      showAuthError('Passwords do not match.');
      return;
    }
    const btn = $('forgot-reset-btn');
    btn.disabled = true;
    try {
      const res = await fetch('/api/auth/forgot/reset', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          identifier: state.forgotIdentifier,
          resetToken: state.forgotResetToken,
          newPassword,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        showAuthError(data.error || 'Password reset failed.');
        return;
      }
      $('forgot-identifier').value = '';
      $('forgot-otp').value = '';
      $('forgot-new-password').value = '';
      $('forgot-confirm-password').value = '';
      state.forgotIdentifier = '';
      state.forgotResetToken = '';
      switchAuthTab('login');
      showAuthSuccess(data.message || 'Password reset! You can now log in.');
    } catch {
      showAuthError('Network error. Please try again.');
    } finally {
      btn.disabled = false;
    }
  };
}

async function authenticate(path, payload, btnId = null, defaultLabel = '') {
  showAuthError('');
  showAuthSuccess('');
  if (btnId) setSubmitLoading(btnId, true, defaultLabel);
  try {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok) {
      showAuthError(data.error || 'Authentication failed.');
      if (res.status === 429 && data.retryAfter) {
        startLockoutCountdown(Math.min(data.retryAfter, 900));
      }
      return;
    }
    state.token = data.token;
    localStorage.setItem('nexus_token', state.token);
    state.me = data.user;
    state.messages = {};
    state.activeConvoId = null;
    $('login-password').value = '';
    $('register-password').value = '';
    await bootAppData();
  } catch {
    showAuthError('Cannot reach the server. Please check your connection.');
  } finally {
    if (btnId && !state.lockoutTimer) setSubmitLoading(btnId, false, defaultLabel);
    else if (btnId) {
      const spinner = $(btnId)?.querySelector('.btn-spinner');
      if (spinner) spinner.classList.add('hidden');
    }
  }
}

// ── Boot & Init ──────────────────────────────────────────────────────────────
async function captureInviteFromUrl() {
  const params = new URLSearchParams(location.search);
  const inviteUser = (params.get('add') || '').trim().replace(/^@/, '');
  if (inviteUser) {
    sessionStorage.setItem('nexus_pending_invite', inviteUser);
    history.replaceState({}, '', location.pathname);
  }
  const pending = sessionStorage.getItem('nexus_pending_invite');
  if (pending && !state.token) {
    try {
      const res = await fetch(`/api/invite/${encodeURIComponent(pending)}`);
      if (res.ok) {
        const inviter = await res.json();
        const banner = $('invite-banner');
        if (banner) {
          banner.innerHTML = `
            ${avatarHtml(inviter, 'sm')}
            <div>
              <strong>${escapeHtml(inviter.name)} (@${escapeHtml(inviter.username)}) invited you!</strong>
              <span>Log in or sign up to connect and start chatting automatically.</span>
            </div>`;
          banner.classList.remove('hidden');
        }
      }
    } catch {}
  }
}

async function processPendingInvite() {
  const pending = sessionStorage.getItem('nexus_pending_invite');
  if (!pending || !state.me) return;
  sessionStorage.removeItem('nexus_pending_invite');
  $('invite-banner')?.classList.add('hidden');
  if (pending.toLowerCase() === (state.me.username || '').toLowerCase()) return;
  try {
    const res = await api('/api/friends/accept-invite', {
      method: 'POST',
      body: JSON.stringify({ username: pending }),
    });
    const data = await res.json();
    if (!res.ok) {
      showToast('Invite link', data.error || 'Could not connect.');
      return;
    }
    if (data.user) upsertUser(data.user);
    await loadConversations();
    renderPendingRequestsBanner();
    showToast('Friend connected!', `You and ${data.user.name} are now friends.`);
    if (data.conversation) openConversation(data.conversation.id);
  } catch {}
}

async function init() {
  applyTheme(state.theme);
  setupAuthListeners();
  initPublicConfig();
  await captureInviteFromUrl();

  if (!state.token) {
    showAuth();
    return;
  }

  try {
    [state.me, state.users, state.notifications] = await Promise.all([
      api('/api/me').then((r) => r.json()),
      api('/api/users').then((r) => r.json()),
      api('/api/notifications').then((r) => r.json()),
    ]);
    await finishBoot();
  } catch (e) {
    console.error('Init failed:', e.message);
    localStorage.removeItem('nexus_token');
    state.token = null;
    showAuth();
  }
}

async function bootAppData() {
  [state.users, state.notifications] = await Promise.all([
    api('/api/users').then((r) => r.json()),
    api('/api/notifications').then((r) => r.json()),
  ]);
  await finishBoot();
}

async function finishBoot() {
  hideAuth();
  applyMe();
  await loadConversations();
  renderPendingRequestsBanner();
  updateNotificationDot();
  setupWebSocket();
  setupEventListeners();
  buildEmojiPicker();
  await processPendingInvite();
}

function applyMe() {
  $('my-name').textContent = state.me.name;
  $('chip-name').textContent = state.me.name;
  setUserAvatar($('my-avatar'), state.me);
  setUserAvatar($('chip-avatar'), state.me);
}

// ── WebSocket ────────────────────────────────────────────────────────────────
function setupWebSocket() {
  if (state.ws) {
    state.ws.onclose = null;
    state.ws.close();
  }
  if (!state.token) return;
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const socket = new WebSocket(`${proto}://${location.host}?token=${encodeURIComponent(state.token)}`);
  state.ws = socket;

  socket.onmessage = ({ data }) => {
    try {
      handleWSMessage(JSON.parse(data));
    } catch (err) {
      console.error('WS parse error:', err);
    }
  };

  socket.onclose = (ev) => {
    if (ev.code === 4001) return; // Unauthorized — do not reconnect loop
    if (state.ws === socket && state.token && $('auth-screen').classList.contains('hidden')) {
      setTimeout(setupWebSocket, 2500);
    }
  };
}

function wsSend(payload) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify(payload));
  }
}

function handleWSMessage(msg) {
  switch (msg.type) {
    case 'new_message': {
      const { conversationId, message } = msg;
      if (!state.messages[conversationId]) state.messages[conversationId] = [];

      // Deduplicate (prevents double-rendering sent messages)
      const exists = state.messages[conversationId].some((m) => m.id === message.id);
      if (!exists) {
        state.messages[conversationId].push(message);
      }

      const convo = state.conversations.find((c) => c.id === conversationId);
      if (convo) {
        convo.lastMessage = message;
        convo.timestamp = message.timestamp;
        if (message.senderId !== state.me.id && state.activeConvoId !== conversationId) {
          convo.unreadCount = (convo.unreadCount || 0) + 1;
        }
        state.conversations.sort((a, b) => b.timestamp - a.timestamp);
        renderConversationList();
      } else {
        loadConversations();
      }

      if (state.activeConvoId === conversationId && !exists) {
        appendMessage(message, conversationId);
        scrollToBottom();
        if (message.attachment) renderInfoPanel(conversationId);
      } else if (message.senderId !== state.me.id && !exists) {
        const sender = state.users.find((u) => u.id === message.senderId);
        if (sender) showToast(sender.name, message.text || message.attachment?.name || 'New message', conversationId);
        updateTotalUnread();
      }

      if (message.senderId !== state.me.id) {
        wsSend({ type: 'mark_delivered', conversationId, messageId: message.id });
        if (state.activeConvoId === conversationId) {
          wsSend({ type: 'mark_read', conversationId, messageId: message.id });
        }
      }
      break;
    }

    case 'message_delivered': {
      const msgs = state.messages[msg.conversationId];
      const m = msgs?.find((x) => x.id === msg.messageId);
      if (m && !(m.deliveredTo || []).includes(msg.userId)) {
        m.deliveredTo = [...(m.deliveredTo || []), msg.userId];
        if (state.activeConvoId === msg.conversationId) renderMessages(msg.conversationId);
      }
      break;
    }

    case 'message_read': {
      const msgs = state.messages[msg.conversationId];
      const m = msgs?.find((x) => x.id === msg.messageId);
      if (m && !(m.readBy || []).includes(msg.userId)) {
        m.readBy = [...(m.readBy || []), msg.userId];
        if (state.activeConvoId === msg.conversationId) renderMessages(msg.conversationId);
      }
      break;
    }

    case 'message_deleted': {
      const msgs = state.messages[msg.conversationId];
      const m = msgs?.find((x) => x.id === msg.messageId);
      if (m) {
        m.text = msg.text;
        m.attachment = null;
        m.deleted = true;
        if (state.activeConvoId === msg.conversationId) {
          renderMessages(msg.conversationId);
          renderInfoPanel(msg.conversationId);
        }
      }
      break;
    }

    case 'message_reaction': {
      const msgs = state.messages[msg.conversationId];
      const m = msgs?.find((x) => x.id === msg.messageId);
      if (m) {
        m.reactions = msg.reactions;
        if (state.activeConvoId === msg.conversationId) renderMessages(msg.conversationId);
      }
      break;
    }

    case 'typing': {
      if (state.activeConvoId !== msg.conversationId) break;
      const indicator = $('typing-indicator');
      if (msg.typing) {
        const user = state.users.find((u) => u.id === msg.userId);
        if (user) setUserAvatar($('typing-avatar'), user);
        indicator.classList.remove('hidden');
        scrollToBottom();
      } else {
        indicator.classList.add('hidden');
      }
      break;
    }

    case 'friend_request_received': {
      if (msg.user) upsertUser(msg.user);
      renderPendingRequestsBanner();
      renderAddFriendPendingList();
      if (state.currentView !== 'chats') renderUtilityView(state.currentView);
      break;
    }

    case 'friend_updated': {
      upsertUser(msg.user);
      if (msg.conversation) {
        const idx = state.conversations.findIndex((c) => c.id === msg.conversation.id);
        if (idx >= 0) state.conversations[idx] = msg.conversation;
        else state.conversations.unshift(msg.conversation);
      }
      loadConversations();
      renderPendingRequestsBanner();
      renderAddFriendPendingList();
      if (state.currentView !== 'chats') renderUtilityView(state.currentView);
      break;
    }

    case 'conversation_added': {
      const idx = state.conversations.findIndex((c) => c.id === msg.conversation.id);
      if (idx >= 0) state.conversations[idx] = msg.conversation;
      else state.conversations.unshift(msg.conversation);
      renderConversationList();
      showToast('Group chat', `${msg.conversation.name} was added to your chats.`, msg.conversation.id);
      break;
    }

    case 'conversation_updated':
      loadConversations();
      break;

    case 'notification':
      state.notifications.unshift(msg.notification);
      updateNotificationDot();
      showToast('Notification', msg.notification.text);
      break;

    case 'presence': {
      upsertUser(msg.user);
      state.conversations.forEach((convo) => {
        if (!convo.isGroup && convo.user.id === msg.user.id) convo.user = msg.user;
      });
      renderConversationList();
      // Update active chat header status live
      const active = state.conversations.find((c) => c.id === state.activeConvoId);
      if (active && !active.isGroup && active.user.id === msg.user.id) {
        updateChatHeaderStatus(active);
      }
      if (state.currentView !== 'chats') renderUtilityView(state.currentView);
      break;
    }

    case 'notifications_read':
      state.notifications.forEach((n) => { n.read = true; });
      updateNotificationDot();
      break;

    // WebRTC Call Signaling
    case 'call_offer':
      handleIncomingCallOffer(msg);
      break;
    case 'call_answer':
      if (peerConnection && msg.sdp) {
        peerConnection.setRemoteDescription(new RTCSessionDescription(msg.sdp)).catch(() => {});
        $('call-status-text').textContent = 'Connected';
      }
      break;
    case 'ice_candidate':
      if (peerConnection && msg.candidate) {
        peerConnection.addIceCandidate(new RTCIceCandidate(msg.candidate)).catch(() => {});
      }
      break;
    case 'call_reject':
      showToast('Call declined', msg.reason || 'The recipient declined the call.');
      endCall(false);
      break;
    case 'call_end':
      showToast('Call ended', 'The other participant ended the call.');
      endCall(false);
      break;
  }
}

function upsertUser(user) {
  if (!user) return;
  const idx = state.users.findIndex((u) => u.id === user.id);
  if (idx >= 0) state.users[idx] = user;
  else state.users.push(user);
}

// ── Conversations ────────────────────────────────────────────────────────────
async function loadConversations() {
  const convos = await api('/api/conversations').then((r) => r.json());
  state.conversations = convos;
  renderConversationList();
  updateTotalUnread();
}

function filterConversationsByTab() {
  const q = state.searchQuery.trim().toLowerCase();
  return state.conversations.filter((c) => {
    if (state.activeTab === 'archive' && !c.archived) return false;
    if (state.activeTab === 'groups' && (!c.isGroup || c.archived)) return false;
    if (state.activeTab === 'primary' && c.archived) return false;
    if (q) {
      const name = (c.user?.name || c.name || '').toLowerCase();
      const handle = (c.user?.username || '').toLowerCase();
      const preview = (c.lastMessage?.text || '').toLowerCase();
      return name.includes(q) || handle.includes(q) || preview.includes(q);
    }
    return true;
  });
}

function renderConversationList() {
  const list = $('conversation-list');
  list.innerHTML = '';

  const convos = filterConversationsByTab();
  if (!convos.length) {
    list.innerHTML = `<div class="empty-list">No conversations here yet.</div>`;
    return;
  }

  convos.forEach((convo) => {
    const { user, lastMessage, unreadCount, timestamp, id } = convo;
    const item = document.createElement('div');
    item.className = 'convo-item' + (id === state.activeConvoId ? ' active' : '');
    item.dataset.id = id;

    const groupMeta = convo.isGroup ? `${convo.participants?.length || 0} members` : displayHandle(user);
    const previewRaw = lastMessage
      ? (lastMessage.text || (lastMessage.attachment ? `📎 ${lastMessage.attachment.name}` : ''))
      : groupMeta;
    const preview = previewRaw.length > 38 ? `${previewRaw.slice(0, 38)}…` : previewRaw;

    item.innerHTML = `
      <div class="convo-avatar-wrap">
        ${avatarHtml(user, 'md')}
        ${!convo.isGroup && user.online ? '<div class="online-dot"></div>' : ''}
      </div>
      <div class="convo-body">
        <div class="convo-top">
          <span class="convo-name">${escapeHtml(user.name)}</span>
          <span class="convo-time">${timestamp ? escapeHtml(formatTime(timestamp)) : ''}</span>
        </div>
        <div class="convo-preview">${escapeHtml(preview)}</div>
      </div>
      ${unreadCount > 0 ? `<div class="unread-count">${unreadCount}</div>` : ''}
    `;

    item.onclick = () => openConversation(id);
    list.appendChild(item);
  });
}

function updateTotalUnread() {
  const total = state.conversations.filter((c) => !c.archived).reduce((s, c) => s + (c.unreadCount || 0), 0);
  const badge = $('total-unread');
  badge.textContent = total;
  badge.classList.toggle('hidden', total === 0);
  $('new-count').textContent = `${total} New`;
}

function updateNotificationDot() {
  const dot = $('notif-btn').querySelector('.notif-dot');
  const unread = state.notifications.some((n) => !n.read);
  dot.classList.toggle('hidden', !unread);
}

function updateChatHeaderStatus(convo) {
  const statusEl = $('chat-status');
  if (convo.isGroup) {
    statusEl.textContent = `${convo.participants?.length || 0} members`;
    statusEl.className = 'status-text';
  } else if (convo.user.online) {
    statusEl.textContent = 'Online';
    statusEl.className = 'status-text';
  } else {
    statusEl.textContent = 'Offline';
    statusEl.className = 'status-text offline';
  }
}

// ── Open Conversation & Right Shared-Files Panel ─────────────────────────────
async function openConversation(convoId) {
  state.activeConvoId = convoId;
  state.currentView = 'chats';
  setActiveNav('chats');
  hideUtilityPanel();
  clearReplyContext();
  clearPendingAttachment();
  $('typing-indicator').classList.add('hidden');

  const convo = state.conversations.find((c) => c.id === convoId);
  if (convo) convo.unreadCount = 0;
  renderConversationList();
  updateTotalUnread();

  $('chat-empty').classList.add('hidden');
  $('chat-active').classList.remove('hidden');

  if (convo) {
    setUserAvatar($('chat-avatar'), convo.user);
    $('chat-name').textContent = convo.user.name;
    $('group-manage-btn').classList.toggle('hidden', !convo.isGroup);
    $('archive-chat-btn').classList.toggle('active-toggle', Boolean(convo.archived));
    updateChatHeaderStatus(convo);
  }

  const msgs = await api(`/api/conversations/${convoId}/messages`).then((r) => r.json());
  state.messages[convoId] = msgs;

  msgs.forEach((m) => {
    if (m.senderId !== state.me.id && !(m.readBy || []).includes(state.me.id)) {
      m.readBy = [...(m.readBy || []), state.me.id];
      wsSend({ type: 'mark_read', conversationId: convoId, messageId: m.id });
    }
  });

  renderMessages(convoId);
  renderInfoPanel(convoId);
  scrollToBottom(true);
  $('message-input').focus();

  if (window.innerWidth <= 820) {
    $('chat-window').classList.add('mobile-open');
  }
}

function renderInfoPanel(convoId) {
  const panel = $('info-panel');
  const convo = state.conversations.find((c) => c.id === convoId);
  if (!convo || !state.infoPanelOpen) {
    panel.classList.add('hidden');
    return;
  }
  panel.classList.remove('hidden');
  setUserAvatar($('info-avatar'), convo.user);
  $('info-name').textContent = convo.user.name;
  $('info-handle').textContent = convo.isGroup
    ? `${convo.participants?.length || 0} members`
    : (displayHandle(convo.user) || (convo.user.online ? 'Online now' : 'Offline'));
  $('info-bio').textContent = convo.user.bio || (convo.isGroup ? 'Group conversation' : 'Connected on Nexus');

  const msgs = state.messages[convoId] || [];
  const attachments = msgs
    .filter((m) => !m.deleted && m.attachment)
    .map((m) => m.attachment)
    .reverse();

  const photos = attachments.filter((a) => a.kind === 'photo');
  const videos = attachments.filter((a) => a.kind === 'video');
  const docs = attachments.filter((a) => a.kind === 'doc');

  $('count-photos').textContent = photos.length;
  $('count-videos').textContent = videos.length;
  $('count-docs').textContent = docs.length;

  const filtered =
    state.fileFilter === 'video' ? videos :
    state.fileFilter === 'doc' ? docs :
    state.fileFilter === 'photo' ? photos : attachments;

  const grid = $('recent-files-grid');
  if (!filtered.length) {
    grid.innerHTML = `<div class="empty-files">No shared files yet</div>`;
    return;
  }

  grid.innerHTML = filtered
    .slice(0, 9)
    .map((file, idx) => {
      if (file.kind === 'photo') {
        return `<button class="recent-file-tile" type="button" data-preview-idx="${idx}" title="${escapeAttr(file.name)}">
          <img src="${escapeAttr(file.dataUrl)}" alt="${escapeAttr(file.name)}" />
        </button>`;
      }
      return `<a class="recent-file-tile" href="${escapeAttr(file.dataUrl)}" download="${escapeAttr(file.name)}" title="${escapeAttr(file.name)}">
        <svg viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>
        <span>${escapeHtml(file.name)}</span>
      </a>`;
    })
    .join('');

  grid.querySelectorAll('[data-preview-idx]').forEach((btn) => {
    btn.onclick = () => {
      const file = filtered[Number(btn.dataset.previewIdx)];
      if (file) openLightbox(file.name, file.dataUrl);
    };
  });
}

function openLightbox(title, src) {
  openActionModal(title || 'Image Preview', `<img class="lightbox-img" src="${escapeAttr(src)}" alt="${escapeAttr(title)}" />`);
}

// ── Messages Rendering (XSS-Safe, Zero Inline Onclick) ──────────────────────
function renderMessages(convoId) {
  const area = $('messages-area');
  area.innerHTML = '';
  const msgs = state.messages[convoId] || [];

  let lastDate = null;
  msgs.forEach((msg) => {
    const msgDate = new Date(msg.timestamp).toDateString();
    if (msgDate !== lastDate) {
      const divider = document.createElement('div');
      divider.className = 'msg-date-divider';
      divider.textContent = formatDateDivider(msg.timestamp);
      area.appendChild(divider);
      lastDate = msgDate;
    }
    area.appendChild(createMessageEl(msg, convoId));
  });
}

function appendMessage(msg, convoId) {
  const area = $('messages-area');
  const msgs = state.messages[convoId] || [];
  if (msgs.length >= 2) {
    const prevDate = new Date(msgs[msgs.length - 2].timestamp).toDateString();
    const newDate = new Date(msg.timestamp).toDateString();
    if (prevDate !== newDate) {
      const divider = document.createElement('div');
      divider.className = 'msg-date-divider';
      divider.textContent = formatDateDivider(msg.timestamp);
      area.appendChild(divider);
    }
  } else if (msgs.length === 1) {
    const divider = document.createElement('div');
    divider.className = 'msg-date-divider';
    divider.textContent = formatDateDivider(msg.timestamp);
    area.appendChild(divider);
  }
  area.appendChild(createMessageEl(msg, convoId));
}

function createMessageEl(msg, convoId) {
  const isSent = msg.senderId === state.me.id;
  const row = document.createElement('div');
  row.className = `msg-row ${isSent ? 'sent' : 'received'}`;
  row.dataset.id = msg.id;

  const convo = state.conversations.find((c) => c.id === convoId);
  const sender = isSent
    ? state.me
    : (state.users.find((u) => u.id === msg.senderId) || convo?.participants?.find((u) => u.id === msg.senderId) || convo?.user);

  const isRead = isSent && convo?.isGroup
    ? (msg.readBy?.length || 0) > 1
    : (isSent && convo?.user ? msg.readBy?.includes(convo.user.id) : false);
  const isDelivered = isSent && convo?.isGroup
    ? (msg.deliveredTo?.length || 0) > 1
    : (isSent && convo?.user ? msg.deliveredTo?.includes(convo.user.id) : false);

  const avatar = !isSent ? avatarHtml(sender, 'xs', 'msg-avatar') : '';
  const senderName = !isSent && convo?.isGroup
    ? `<div class="msg-sender-name">${escapeHtml(sender?.name || 'Member')}</div>`
    : '';

  let tickSvg = `<svg viewBox="0 0 24 24"><polyline points="20 6 9 17 4 12"/></svg>`;
  let tickClass = '';
  if (isRead) {
    tickSvg = `<svg viewBox="0 0 24 24"><path d="M18 6 7 17l-5-5"/><path d="M22 10l-9.5 9.5L11 18"/></svg>`;
    tickClass = 'read';
  } else if (isDelivered) {
    tickSvg = `<svg viewBox="0 0 24 24"><path d="M18 6 7 17l-5-5"/><path d="M22 10l-9.5 9.5L11 18"/></svg>`;
    tickClass = 'delivered';
  }

  const quotedReply = msg.replyTo && !msg.deleted
    ? `<div class="quoted-reply"><span class="qr-name">${escapeHtml(msg.replyTo.name)}</span><span class="qr-text">${escapeHtml(msg.replyTo.text)}</span></div>`
    : '';

  let attachmentHtml = '';
  if (msg.attachment && !msg.deleted) {
    if (msg.attachment.kind === 'photo') {
      attachmentHtml = `<img class="msg-attachment-img" src="${escapeAttr(msg.attachment.dataUrl)}" alt="${escapeAttr(msg.attachment.name)}" data-lightbox-title="${escapeAttr(msg.attachment.name)}" />`;
    } else {
      attachmentHtml = `<a class="msg-attachment-doc" href="${escapeAttr(msg.attachment.dataUrl)}" download="${escapeAttr(msg.attachment.name)}">📎 ${escapeHtml(msg.attachment.name)}</a>`;
    }
  }

  let reactionsHtml = '';
  if (msg.reactions && Object.keys(msg.reactions).length > 0) {
    const counts = {};
    Object.values(msg.reactions).forEach((e) => { counts[e] = (counts[e] || 0) + 1; });
    reactionsHtml =
      `<div class="msg-reactions">` +
      Object.entries(counts)
        .map(([e, c]) => `<span class="reaction-badge">${escapeHtml(e)} ${c > 1 ? c : ''}</span>`)
        .join('') +
      `</div>`;
  }

  const bubbleClass = msg.deleted ? 'msg-bubble deleted' : 'msg-bubble';
  const textHtml = msg.text ? (msg.deleted ? `<em>${escapeHtml(msg.text)}</em>` : escapeHtml(msg.text)) : '';

  row.innerHTML = `
    ${avatar}
    <div class="msg-content">
      ${senderName}
      <div class="${bubbleClass}">
        ${quotedReply}
        ${attachmentHtml}
        ${textHtml}
      </div>
      <div class="msg-meta">
        <span>${escapeHtml(formatMsgTime(msg.timestamp))}</span>
        ${isSent ? `<span class="msg-tick ${tickClass}">${tickSvg}</span>` : ''}
      </div>
      ${reactionsHtml}
    </div>
    <div class="msg-actions">
      ${!msg.deleted ? `
        <button class="msg-action-btn" type="button" data-msg-action="react" title="React">
          <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><path d="M8 14s1.5 2 4 2 4-2 4-2"/><line x1="9" y1="9" x2="9.01" y2="9"/><line x1="15" y1="9" x2="15.01" y2="9"/></svg>
        </button>
        <button class="msg-action-btn" type="button" data-msg-action="reply" title="Reply">
          <svg viewBox="0 0 24 24"><path d="M3 12h14c1.66 0 3 1.34 3 3v4"/><polyline points="8 7 3 12 8 17"/></svg>
        </button>
      ` : ''}
      ${isSent && !msg.deleted ? `
        <button class="msg-action-btn danger" type="button" data-msg-action="delete" title="Delete">
          <svg viewBox="0 0 24 24"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg>
        </button>
      ` : ''}
    </div>
  `;

  return row;
}

async function deleteMessage(msgId) {
  if (!confirm('Delete this message for everyone?')) return;
  try {
    const res = await api(`/api/conversations/${state.activeConvoId}/messages/${msgId}`, { method: 'DELETE' });
    if (!res.ok) throw new Error('Delete failed');
  } catch {
    showToast('Error', 'Failed to delete message.');
  }
}

function toggleReactionMenu(btnEl, msgId) {
  activeReactMsgId = msgId;
  const bar = $('reaction-bar');
  const rect = btnEl.getBoundingClientRect();
  bar.style.top = `${Math.max(12, rect.top - 48)}px`;
  bar.style.left = `${Math.max(12, Math.min(window.innerWidth - 250, rect.left - 80))}px`;
  bar.classList.remove('hidden');
}

async function reactToMessage(emoji) {
  $('reaction-bar').classList.add('hidden');
  if (!activeReactMsgId || !state.activeConvoId) return;
  const msgId = activeReactMsgId;
  activeReactMsgId = null;
  try {
    await api(`/api/conversations/${state.activeConvoId}/messages/${msgId}/react`, {
      method: 'POST',
      body: JSON.stringify({ emoji }),
    });
  } catch {
    showToast('Error', 'Failed to add reaction.');
  }
}

function scrollToBottom(instant = false) {
  const area = $('messages-area');
  area.scrollTo({ top: area.scrollHeight, behavior: instant ? 'instant' : 'smooth' });
}

// ── Send Message & Secure Attachments ────────────────────────────────────────
function handleFileSelection(file) {
  if (!file) return;
  if (FORBIDDEN_EXT_RE.test(file.name)) {
    showToast('Blocked file', 'Executable or double-extension files (e.g. .php, .svg, .js) are not allowed.');
    return;
  }
  if (file.size > MAX_ATTACHMENT_BYTES) {
    showToast('File too large', 'Attachments must be 1.5 MB or smaller.');
    return;
  }
  const reader = new FileReader();
  reader.onload = () => {
    state.pendingAttachment = {
      name: file.name,
      dataUrl: reader.result,
    };
    const kind = file.type.startsWith('image/') ? 'PHOTO' : file.type.startsWith('video/') ? 'VIDEO' : 'DOC';
    $('attachment-chip-kind').textContent = kind;
    $('attachment-chip-name').textContent = file.name;
    $('attachment-preview').classList.remove('hidden');
    $('message-input').focus();
  };
  reader.readAsDataURL(file);
}

function clearPendingAttachment() {
  state.pendingAttachment = null;
  $('attachment-preview').classList.add('hidden');
  $('photo-file-input').value = '';
  $('doc-file-input').value = '';
}

async function sendMessage() {
  const input = $('message-input');
  const text = input.value.trim();
  const attachment = state.pendingAttachment;
  if ((!text && !attachment) || !state.activeConvoId) return;

  const convoId = state.activeConvoId;
  const body = { text };
  if (state.replyingTo) body.replyTo = state.replyingTo;
  if (attachment) body.attachment = attachment;

  input.value = '';
  clearReplyContext();
  clearPendingAttachment();
  emitTypingState(false);

  try {
    const res = await api(`/api/conversations/${convoId}/messages`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) {
      showToast('Send failed', data.error || 'Could not send message.');
      return;
    }
    if (!state.messages[convoId]) state.messages[convoId] = [];
    if (!state.messages[convoId].some((m) => m.id === data.id)) {
      state.messages[convoId].push(data);
      appendMessage(data, convoId);
      scrollToBottom();
      if (data.attachment) renderInfoPanel(convoId);
    }
  } catch (e) {
    console.error('Send failed:', e);
  }
}

function emitTypingState(isTyping) {
  if (!state.activeConvoId) return;
  if (state.isTypingSent === isTyping) return;
  state.isTypingSent = isTyping;
  wsSend({ type: 'typing', conversationId: state.activeConvoId, typing: isTyping });
}

// ── Emoji Picker ─────────────────────────────────────────────────────────────
function buildEmojiPicker() {
  const grid = $('emoji-grid');
  grid.innerHTML = '';
  EMOJIS.forEach((emoji) => {
    const span = document.createElement('span');
    span.textContent = emoji;
    span.onclick = (e) => {
      e.stopPropagation();
      const input = $('message-input');
      input.value += emoji;
      input.focus();
    };
    grid.appendChild(span);
  });
}

// ── New Chat, Friends, Groups, Profile ──────────────────────────────────────
function openNewChatModal() {
  $('new-chat-modal').classList.remove('hidden');
  renderUserList('');
  $('modal-search').focus();
}

function closeNewChatModal() {
  $('new-chat-modal').classList.add('hidden');
}

function renderUserList(query) {
  const list = $('modal-user-list');
  list.innerHTML = '';
  const q = query.toLowerCase();
  const filtered = state.users.filter(
    (u) => u.id !== state.me.id && (u.name.toLowerCase().includes(q) || (u.username || '').toLowerCase().includes(q))
  );
  if (!filtered.length) {
    list.innerHTML = `<div class="empty-list">No matching users.</div>`;
    return;
  }
  filtered.forEach((user) => {
    const item = document.createElement('div');
    item.className = 'user-list-item';
    item.innerHTML = `
      ${avatarHtml(user, 'md')}
      <div class="info">
        <div class="name">${escapeHtml(user.name)}</div>
        <div class="sub">${escapeHtml(displayHandle(user))} · ${user.online ? 'Online' : 'Offline'} · ${escapeHtml(friendLabel(user.friendStatus))}</div>
      </div>
      <button class="mini-action ${user.friendStatus === 'friends' ? 'primary' : ''}" type="button">
        ${user.friendStatus === 'friends' ? 'Chat' : user.friendStatus === 'pending' ? 'Accept' : user.friendStatus === 'requested' ? 'Requested' : 'Add'}
      </button>
    `;
    item.onclick = (e) => {
      if (e.target.closest('button')) return;
      showProfile(user.id);
    };
    item.querySelector('button').onclick = async (e) => {
      e.stopPropagation();
      closeNewChatModal();
      if (user.friendStatus === 'friends') await startChat(user.id);
      else if (user.friendStatus === 'pending') await acceptFriend(user.id);
      else if (user.friendStatus === 'none') await requestFriend(user.id);
    };
    list.appendChild(item);
  });
}

function friendLabel(status) {
  return { friends: 'Friend', pending: 'Wants to connect', requested: 'Request sent', none: 'Not connected', me: 'You' }[status] || 'Not connected';
}

async function requestFriend(userId) {
  const result = await api(`/api/friends/${userId}/request`, { method: 'POST' }).then((r) => r.json());
  if (result.user) upsertUser(result.user);
  showToast('Friend request', `${result.user?.name || 'User'}: ${friendLabel(result.status)}`);
  if (state.currentView !== 'chats') renderUtilityView(state.currentView);
}

async function acceptFriend(userId, openChatNow = false) {
  const res = await api(`/api/friends/${userId}/accept`, { method: 'POST' });
  const result = await res.json();
  if (!res.ok) {
    showToast('Friend request', result.error || 'Could not accept request.');
    return;
  }
  if (result.user) upsertUser(result.user);
  if (result.conversation) {
    const idx = state.conversations.findIndex((c) => c.id === result.conversation.id);
    if (idx >= 0) state.conversations[idx] = result.conversation;
    else state.conversations.unshift(result.conversation);
  }
  await loadConversations();
  renderPendingRequestsBanner();
  renderAddFriendPendingList();
  showToast('Friend added', `${result.user?.name || 'User'} is now in your contacts.`, result.conversation?.id);
  if (openChatNow && result.conversation) openConversation(result.conversation.id);
  else if (state.currentView !== 'chats') renderUtilityView(state.currentView);
}

async function declineFriend(userId) {
  const res = await api(`/api/friends/${userId}/decline`, { method: 'POST' });
  const result = await res.json();
  if (res.ok && result.user) upsertUser(result.user);
  renderPendingRequestsBanner();
  renderAddFriendPendingList();
  if (state.currentView !== 'chats') renderUtilityView(state.currentView);
}

async function removeFriend(userId) {
  const result = await api(`/api/friends/${userId}`, { method: 'DELETE' }).then((r) => r.json());
  if (result.user) upsertUser(result.user);
  renderPendingRequestsBanner();
  showToast('Contact updated', `${result.user?.name || 'User'} was removed from friends.`);
  if (state.currentView !== 'chats') renderUtilityView(state.currentView);
}

function getMyInviteUrl() {
  return `${location.origin}/?add=${encodeURIComponent(state.me?.username || '')}`;
}

function renderPendingRequestsBanner() {
  const banner = $('pending-requests-banner');
  if (!banner) return;
  const incoming = state.users.filter((u) => u.friendStatus === 'pending');
  if (!incoming.length) {
    banner.classList.add('hidden');
    banner.innerHTML = '';
    return;
  }
  banner.classList.remove('hidden');
  banner.innerHTML = `
    <div class="pending-banner-head">
      <span>Friend Requests (${incoming.length})</span>
    </div>
    ${incoming.map((u) => `
      <div class="pending-req-row" data-req-user="${escapeAttr(u.id)}">
        ${avatarHtml(u, 'xs')}
        <div class="pending-req-info">
          <strong>${escapeHtml(u.name)}</strong>
          <small>${escapeHtml(displayHandle(u))}</small>
        </div>
        <div class="pending-req-actions">
          <button class="mini-action primary" type="button" data-req-act="accept">Accept</button>
          <button class="mini-action" type="button" data-req-act="decline">✕</button>
        </div>
      </div>`).join('')}
  `;
  banner.querySelectorAll('[data-req-act]').forEach((btn) => {
    btn.onclick = async () => {
      const uid = btn.closest('[data-req-user]').dataset.reqUser;
      if (btn.dataset.reqAct === 'accept') await acceptFriend(uid, true);
      else await declineFriend(uid);
    };
  });
}

function openAddFriendModal() {
  $('add-friend-modal').classList.remove('hidden');
  $('my-invite-link').value = getMyInviteUrl();
  $('quick-add-input').value = '';
  $('quick-add-feedback').classList.add('hidden');
  renderAddFriendPendingList();
  $('quick-add-input').focus();
}

function closeAddFriendModal() {
  $('add-friend-modal').classList.add('hidden');
}

function renderAddFriendPendingList() {
  const section = $('add-friend-pending-section');
  const list = $('add-friend-pending-list');
  if (!section || !list) return;
  const incoming = state.users.filter((u) => u.friendStatus === 'pending');
  section.classList.toggle('hidden', !incoming.length);
  list.innerHTML = incoming.map((u) => `
    <div class="user-list-item" data-modal-req="${escapeAttr(u.id)}">
      ${avatarHtml(u, 'sm')}
      <div class="info">
        <div class="name">${escapeHtml(u.name)}</div>
        <div class="sub">${escapeHtml(displayHandle(u))}</div>
      </div>
      <button class="mini-action primary" type="button" data-mreq="accept">Accept</button>
      <button class="mini-action" type="button" data-mreq="decline">Decline</button>
    </div>`).join('');
  list.querySelectorAll('[data-mreq]').forEach((btn) => {
    btn.onclick = async () => {
      const uid = btn.closest('[data-modal-req]').dataset.modalReq;
      if (btn.dataset.mreq === 'accept') {
        await acceptFriend(uid, true);
        closeAddFriendModal();
      } else {
        await declineFriend(uid);
      }
    };
  });
}

async function startChat(userId) {
  const res = await api('/api/conversations', { method: 'POST', body: JSON.stringify({ userId }) });
  const data = await res.json();
  if (!res.ok) {
    showToast('Chat unavailable', data.error || 'Could not start chat.');
    return;
  }
  const idx = state.conversations.findIndex((c) => c.id === data.id);
  if (idx >= 0) state.conversations[idx] = data;
  else state.conversations.unshift(data);
  openConversation(data.id);
}

async function toggleArchiveActiveChat() {
  if (!state.activeConvoId) return;
  const res = await api(`/api/conversations/${state.activeConvoId}/archive`, { method: 'POST' });
  const data = await res.json();
  if (!res.ok) return;
  const convo = state.conversations.find((c) => c.id === state.activeConvoId);
  if (convo) convo.archived = data.archived;
  $('archive-chat-btn').classList.toggle('active-toggle', data.archived);
  renderConversationList();
  updateTotalUnread();
  showToast('Inbox', data.archived ? 'Conversation moved to Archive.' : 'Conversation restored to Primary.');
}

function openGroupComposer() {
  const friends = state.users.filter((u) => u.friendStatus === 'friends');
  openActionModal('Create Group Chat', `
    <div class="setting-list">
      <label class="settings-row stacked"><span>Group name</span><input id="group-name-input" placeholder="Weekend plan" maxlength="48"></label>
      <div class="group-pick-list">
        ${friends.map((u) => `
          <label class="group-pick-row">
            ${avatarHtml(u, 'sm')}
            <span>${escapeHtml(u.name)} <small>${escapeHtml(displayHandle(u))}</small></span>
            <input class="group-member-check" type="checkbox" value="${escapeAttr(u.id)}">
          </label>`).join('') || '<div class="empty-list">Add friends first, then create a group.</div>'}
      </div>
      <button class="solid-btn full" type="button" id="create-group-submit" ${friends.length ? '' : 'disabled'}>Create group</button>
    </div>`);
  $('create-group-submit').onclick = createGroupChat;
}

async function createGroupChat() {
  const name = $('group-name-input').value.trim();
  const participantIds = Array.from(document.querySelectorAll('.group-member-check:checked')).map((i) => i.value);
  const res = await api('/api/groups', { method: 'POST', body: JSON.stringify({ name, participantIds }) });
  const data = await res.json();
  if (!res.ok) {
    showToast('Group failed', data.error || 'Could not create group.');
    return;
  }
  state.conversations.unshift(data);
  closeActionModal();
  closeNewChatModal();
  openConversation(data.id);
}

function openGroupManager() {
  const convo = state.conversations.find((c) => c.id === state.activeConvoId);
  if (!convo?.isGroup) return;
  const existing = new Set((convo.participants || []).map((u) => u.id));
  const friends = state.users.filter((u) => u.friendStatus === 'friends' && !existing.has(u.id));
  openActionModal(convo.name, `
    <div class="view-header"><h2>${escapeHtml(convo.name)}</h2><p>${convo.participants?.length || 0} members</p></div>
    <div class="group-pick-list">
      ${(convo.participants || []).map((u) => `
        <div class="group-pick-row">
          ${avatarHtml(u, 'sm')}
          <span>${escapeHtml(u.name)} <small>${escapeHtml(displayHandle(u))}</small></span>
        </div>`).join('')}
    </div>
    <div class="view-header"><h2>Add People</h2><p>Only your friends can be added.</p></div>
    <div class="group-pick-list">
      ${friends.map((u) => `
        <label class="group-pick-row">
          ${avatarHtml(u, 'sm')}
          <span>${escapeHtml(u.name)} <small>${escapeHtml(displayHandle(u))}</small></span>
          <input class="group-member-check" type="checkbox" value="${escapeAttr(u.id)}">
        </label>`).join('') || '<div class="empty-list">No more friends to add.</div>'}
    </div>
    <button class="solid-btn full" type="button" id="add-group-members-btn" ${friends.length ? '' : 'disabled'}>Add selected</button>`);
  $('add-group-members-btn').onclick = addGroupMembers;
}

async function addGroupMembers() {
  const participantIds = Array.from(document.querySelectorAll('.group-member-check:checked')).map((i) => i.value);
  const res = await api(`/api/groups/${state.activeConvoId}/participants`, {
    method: 'POST',
    body: JSON.stringify({ participantIds }),
  });
  const data = await res.json();
  if (!res.ok) {
    showToast('Group update failed', data.error || 'Could not add people.');
    return;
  }
  const idx = state.conversations.findIndex((c) => c.id === data.id);
  if (idx >= 0) state.conversations[idx] = data;
  closeActionModal();
  openConversation(data.id);
}

function showProfile(userId) {
  const user = userId === state.me.id ? state.me : state.users.find((u) => u.id === userId);
  if (!user) return;
  openActionModal(user.name, `
    <div class="profile-card">
      ${avatarHtml(user, 'lg')}
      <div>
        <h4>${escapeHtml(user.name)}</h4>
        <p>${escapeHtml(displayHandle(user))} · ${user.online ? 'Online' : 'Offline'} · ${escapeHtml(friendLabel(user.friendStatus))}</p>
        ${user.bio ? `<p>${escapeHtml(user.bio)}</p>` : ''}
      </div>
    </div>
    <div class="modal-actions">${profileButtons(user)}</div>
  `);
  $('action-modal-body').querySelectorAll('button').forEach((btn) => {
    btn.onclick = async () => {
      const action = btn.dataset.action;
      if (action === 'chat') { closeActionModal(); await startChat(user.id); }
      if (action === 'voice') { closeActionModal(); await startCallForUser(user.id, 'voice'); }
      if (action === 'remove') { await removeFriend(user.id); closeActionModal(); }
      if (action === 'accept') { await acceptFriend(user.id); closeActionModal(); }
      if (action === 'add') { await requestFriend(user.id); closeActionModal(); }
      if (action === 'settings') { closeActionModal(); setActiveNav('settings'); renderUtilityView('settings'); }
    };
  });
}

function profileButtons(user) {
  if (user.friendStatus === 'me') return `<button class="solid-btn" type="button" data-action="settings">Open settings</button>`;
  if (user.friendStatus === 'friends') {
    return `
      <button class="solid-btn" type="button" data-action="chat">Message</button>
      <button class="soft-btn" type="button" data-action="voice">Voice call</button>
      <button class="soft-btn danger" type="button" data-action="remove">Remove</button>`;
  }
  if (user.friendStatus === 'pending') return `<button class="solid-btn" type="button" data-action="accept">Accept request</button>`;
  if (user.friendStatus === 'requested') return `<button class="soft-btn" type="button" disabled>Request sent</button>`;
  return `<button class="solid-btn" type="button" data-action="add">Add friend</button>`;
}

function openActionModal(title, bodyHtml) {
  $('action-modal-title').textContent = title;
  $('action-modal-body').innerHTML = bodyHtml;
  $('action-modal').classList.remove('hidden');
}

function closeActionModal() {
  $('action-modal').classList.add('hidden');
}

// ── Utility Views (Explore, Feed, Contacts, Calls, Privacy, Settings) ────────
function renderUtilityView(view) {
  if (view === 'chats') {
    $('page-title').textContent = 'Chats';
    hideUtilityPanel();
    if (state.activeConvoId) {
      $('chat-active').classList.remove('hidden');
      $('chat-empty').classList.add('hidden');
      renderInfoPanel(state.activeConvoId);
    } else {
      $('chat-empty').classList.remove('hidden');
      $('chat-active').classList.add('hidden');
      $('info-panel').classList.add('hidden');
    }
    return;
  }

  $('chat-active').classList.add('hidden');
  $('chat-empty').classList.add('hidden');
  $('info-panel').classList.add('hidden');

  const chatWindow = $('chat-window');
  let panel = $('utility-panel');
  if (!panel) {
    panel = document.createElement('div');
    panel.id = 'utility-panel';
    panel.className = 'utility-panel';
    chatWindow.appendChild(panel);
  }
  panel.classList.remove('hidden');
  $('page-title').textContent = view[0].toUpperCase() + view.slice(1);

  if (view === 'explore') renderExplore(panel);
  if (view === 'feed') renderFeed(panel);
  if (view === 'contacts') renderContacts(panel);
  if (view === 'calls') renderCalls(panel);
  if (view === 'privacy') renderPrivacy(panel);
  if (view === 'settings') renderSettings(panel);
}

function hideUtilityPanel() {
  const panel = $('utility-panel');
  if (panel) panel.classList.add('hidden');
}

function userCard(user) {
  const action =
    user.friendStatus === 'friends' ? 'Message' :
    user.friendStatus === 'pending' ? 'Accept' :
    user.friendStatus === 'requested' ? 'Requested' : 'Add friend';
  return `
    <article class="person-card" data-user="${escapeAttr(user.id)}">
      <div class="person-main">
        ${avatarHtml(user, 'md')}
        <div>
          <h4>${escapeHtml(user.name)}</h4>
          <p>${escapeHtml(displayHandle(user))} · ${user.online ? 'Online' : 'Offline'} · ${escapeHtml(friendLabel(user.friendStatus))}</p>
        </div>
      </div>
      <div class="person-actions">
        <button class="soft-btn" type="button" data-action="profile">Profile</button>
        <button class="solid-btn" type="button" data-action="main" ${user.friendStatus === 'requested' ? 'disabled' : ''}>${action}</button>
      </div>
    </article>`;
}

function bindPersonCards(scope) {
  scope.querySelectorAll('.person-card').forEach((card) => {
    const userId = card.dataset.user;
    card.querySelector('[data-action="profile"]').onclick = () => showProfile(userId);
    card.querySelector('[data-action="main"]').onclick = async () => {
      const user = state.users.find((u) => u.id === userId);
      if (!user) return;
      if (user.friendStatus === 'friends') await startChat(userId);
      else if (user.friendStatus === 'pending') await acceptFriend(userId);
      else if (user.friendStatus === 'none') await requestFriend(userId);
    };
  });
}

async function renderFeed(panel) {
  [state.posts, state.stories] = await Promise.all([
    api('/api/posts').then((r) => r.json()),
    api('/api/stories').then((r) => r.json()),
  ]);
  panel.innerHTML = `
    <div class="view-header"><h2>Feed</h2><p>Share posts and 24-hour stories with people on Nexus.</p></div>
    <section class="story-strip">
      <button class="story-card story-create" type="button" id="new-story-btn">+<span>Your story</span></button>
      ${state.stories.map((s) => `
        <button class="story-card" type="button" data-story="${escapeAttr(s.id)}">
          ${avatarHtml(s.user, 'md')}
          <span>${escapeHtml(s.user.name.split(' ')[0])}</span>
        </button>`).join('') || '<div class="empty-list">No stories yet.</div>'}
    </section>
    <section class="composer">
      <textarea id="post-text" placeholder="Share something..." maxlength="500"></textarea>
      <input id="post-image" placeholder="Optional HTTPS image URL" />
      <button class="solid-btn" type="button" id="publish-post-btn">Publish Post</button>
    </section>
    <section class="feed-list" id="feed-list">
      ${state.posts.map((p) => `
        <article class="post-card" data-post="${escapeAttr(p.id)}">
          <div class="post-head">
            ${avatarHtml(p.user, 'md')}
            <div>
              <h4>${escapeHtml(p.user.name)}</h4>
              <p>${escapeHtml(displayHandle(p.user))} · ${escapeHtml(formatTime(p.createdAt))}</p>
            </div>
          </div>
          ${p.text ? `<p class="post-text">${escapeHtml(p.text)}</p>` : ''}
          ${p.imageUrl ? `<img class="post-image" src="${escapeAttr(p.imageUrl)}" alt="" />` : ''}
          <button class="soft-btn post-like ${p.liked ? 'liked' : ''}" type="button" data-action="like">${p.liked ? 'Liked' : 'Like'} · ${p.likeCount}</button>
        </article>`).join('') || '<div class="empty-list">No posts yet.</div>'}
    </section>`;

  $('new-story-btn').onclick = () => {
    openActionModal('New Story', `
      <div class="setting-list">
        <label class="settings-row stacked"><span>Story text</span><input id="story-text-input" placeholder="What is happening?" maxlength="180"></label>
        <label class="settings-row stacked"><span>Image URL</span><input id="story-image-input" placeholder="Optional HTTPS image URL"></label>
        <button class="solid-btn full" type="button" id="publish-story-btn">Publish story</button>
      </div>`);
    $('publish-story-btn').onclick = async () => {
      const res = await api('/api/stories', {
        method: 'POST',
        body: JSON.stringify({ text: $('story-text-input').value.trim(), imageUrl: $('story-image-input').value.trim() }),
      });
      if (!res.ok) {
        const err = await res.json();
        showToast('Story failed', err.error || 'Could not publish story.');
        return;
      }
      closeActionModal();
      renderUtilityView('feed');
    };
  };

  $('publish-post-btn').onclick = async () => {
    const res = await api('/api/posts', {
      method: 'POST',
      body: JSON.stringify({ text: $('post-text').value.trim(), imageUrl: $('post-image').value.trim() }),
    });
    if (!res.ok) {
      const err = await res.json();
      showToast('Post failed', err.error || 'Could not create post.');
      return;
    }
    renderUtilityView('feed');
  };

  panel.querySelectorAll('.post-card [data-action="like"]').forEach((btn) => {
    btn.onclick = async () => {
      const card = btn.closest('.post-card');
      const result = await api(`/api/posts/${card.dataset.post}/like`, { method: 'POST' }).then((r) => r.json());
      btn.classList.toggle('liked', result.liked);
      btn.textContent = `${result.liked ? 'Liked' : 'Like'} · ${result.likeCount}`;
    };
  });

  panel.querySelectorAll('.story-card[data-story]').forEach((btn) => {
    btn.onclick = () => {
      const story = state.stories.find((item) => item.id === btn.dataset.story);
      if (!story) return;
      openActionModal(`${story.user.name}'s story`, `
        <div class="profile-card">
          ${avatarHtml(story.user, 'lg')}
          <div><h4>${escapeHtml(story.user.name)}</h4>${story.text ? `<p>${escapeHtml(story.text)}</p>` : ''}</div>
        </div>
        ${story.imageUrl ? `<img class="post-image" style="margin-top:12px" src="${escapeAttr(story.imageUrl)}" alt="" />` : ''}`);
    };
  });
}

function renderExplore(panel) {
  const people = state.users.filter((u) => u.id !== state.me.id && u.friendStatus !== 'friends');
  panel.innerHTML = `
    <div class="view-header"><h2>Find People</h2><p>Send a friend request before chatting.</p></div>
    <input class="modal-search" id="people-search" placeholder="Search by name or username" />
    <div class="people-grid" id="people-grid">${people.map(userCard).join('') || '<div class="empty-list">No suggestions right now.</div>'}</div>`;
  bindPersonCards(panel);
  $('people-search').oninput = (e) => {
    const q = e.target.value.toLowerCase();
    const filtered = people.filter((u) => u.name.toLowerCase().includes(q) || (u.username || '').toLowerCase().includes(q));
    $('people-grid').innerHTML = filtered.map(userCard).join('') || '<div class="empty-list">No matching people.</div>';
    bindPersonCards(panel);
  };
}

function renderContacts(panel) {
  const people = state.users.filter((u) => u.id !== state.me.id && u.friendStatus === 'friends');
  panel.innerHTML = `
    <div class="view-header"><h2>Contacts</h2><p>Your accepted friends are ready for chat or calls.</p></div>
    <div class="people-grid">${people.map(userCard).join('') || '<div class="empty-list">No friends yet.</div>'}</div>`;
  bindPersonCards(panel);
}

function renderCalls(panel) {
  const directConvos = state.conversations.filter((c) => !c.isGroup);
  panel.innerHTML = `
    <div class="view-header"><h2>Calls</h2><p>Start a secure voice or video call with any friend.</p></div>
    <div class="setting-list">
      ${directConvos.map((c) => `
        <button class="call-row" type="button" data-convo="${escapeAttr(c.id)}">
          <div>
            <div><strong>${escapeHtml(c.user.name)}</strong></div>
            <small>${c.user.online ? 'Available now' : 'Offline'}</small>
          </div>
          <strong>Call</strong>
        </button>`).join('') || '<div class="empty-list">No contacts available to call.</div>'}
    </div>`;
  panel.querySelectorAll('.call-row').forEach((row) => {
    row.onclick = () => startCall(row.dataset.convo, 'voice');
  });
}

function renderPrivacy(panel) {
  const p = state.me.privacy || { showOnline: true, readReceipts: true, friendAlerts: true, allowCalls: true };
  panel.innerHTML = `
    <div class="view-header"><h2>Privacy &amp; Security</h2><p>Saved directly to your account.</p></div>
    <div class="setting-list">
      <label class="toggle-row"><span>Show online status</span><input type="checkbox" id="priv-online" ${p.showOnline ? 'checked' : ''}><i></i></label>
      <label class="toggle-row"><span>Read receipts</span><input type="checkbox" id="priv-receipts" ${p.readReceipts ? 'checked' : ''}><i></i></label>
      <label class="toggle-row"><span>Friend request alerts</span><input type="checkbox" id="priv-alerts" ${p.friendAlerts ? 'checked' : ''}><i></i></label>
      <label class="toggle-row"><span>Allow calls from friends</span><input type="checkbox" id="priv-calls" ${p.allowCalls ? 'checked' : ''}><i></i></label>
      <button class="solid-btn" type="button" id="save-privacy-btn">Save privacy settings</button>
    </div>`;
  $('save-privacy-btn').onclick = async () => {
    const payload = {
      showOnline: $('priv-online').checked,
      readReceipts: $('priv-receipts').checked,
      friendAlerts: $('priv-alerts').checked,
      allowCalls: $('priv-calls').checked,
    };
    const res = await api('/api/me/privacy', { method: 'PUT', body: JSON.stringify(payload) });
    if (res.ok) {
      state.me.privacy = payload;
      showToast('Privacy updated', 'Your privacy settings were saved.');
    }
  };
}

function renderSettings(panel) {
  panel.innerHTML = `
    <div class="view-header"><h2>Account Settings</h2><p>Update your profile and appearance.</p></div>
    <div class="setting-list">
      <label class="settings-row"><span>Display name</span><input value="${escapeAttr(state.me.name)}" id="display-name-input" maxlength="60"></label>
      <label class="settings-row"><span>Username</span><input value="${escapeAttr(state.me.username || '')}" id="username-input" maxlength="24"></label>
      <label class="settings-row"><span>Phone (OTP)</span><input value="${escapeAttr(state.me.phone || '')}" id="phone-input" placeholder="10 digits" maxlength="15"></label>
      <label class="settings-row stacked"><span>Bio</span><input value="${escapeAttr(state.me.bio || '')}" id="bio-input" placeholder="Short bio" maxlength="160"></label>
      <label class="settings-row stacked"><span>Profile photo URL</span><input value="${escapeAttr(state.me.photoUrl || '')}" id="photo-url-input" placeholder="https://..."></label>
      <button class="solid-btn full" type="button" id="save-settings">Save changes</button>
      <button class="soft-btn full danger" type="button" id="logout-settings">Log out</button>
    </div>`;
  $('save-settings').onclick = async () => {
    const res = await api('/api/me', {
      method: 'PUT',
      body: JSON.stringify({
        name: $('display-name-input').value,
        username: $('username-input').value,
        phone: $('phone-input').value,
        bio: $('bio-input').value,
        photoUrl: $('photo-url-input').value,
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      showToast('Settings failed', data.error || 'Could not save profile.');
      return;
    }
    state.me = data;
    applyMe();
    showToast('Settings saved', 'Your profile was updated.');
  };
  $('logout-settings').onclick = showLogout;
}

// ── WebRTC Voice & Video Calls (Fixed endCall & localStream!) ────────────────
async function startCallForUser(userId, kind) {
  let convo = state.conversations.find((c) => !c.isGroup && c.user.id === userId);
  if (!convo) {
    const res = await api('/api/conversations', { method: 'POST', body: JSON.stringify({ userId }) });
    if (!res.ok) return;
    convo = await res.json();
  }
  await startCall(convo.id, kind);
}

async function startCall(convoId, kind = 'voice') {
  const convo = state.conversations.find((c) => c.id === convoId);
  if (!convo) return;
  activeCallConvoId = convoId;
  setUserAvatar($('call-peer-avatar'), convo.user);
  $('call-peer-name').textContent = convo.user.name;
  $('call-status-text').textContent = kind === 'video' ? 'Starting video call...' : 'Calling...';
  $('call-modal').classList.remove('hidden');

  try {
    if (navigator.mediaDevices?.getUserMedia) {
      localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: kind === 'video' });
      $('local-video').srcObject = localStream;
    }
  } catch {
    showToast('Media permissions', 'Microphone/camera unavailable — ringing without local media.');
  }

  try {
    peerConnection = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
    if (localStream) localStream.getTracks().forEach((track) => peerConnection.addTrack(track, localStream));
    peerConnection.ontrack = (ev) => {
      $('remote-video').srcObject = ev.streams[0];
      $('call-status-text').textContent = 'Connected';
    };
    peerConnection.onicecandidate = (ev) => {
      if (ev.candidate) wsSend({ type: 'ice_candidate', conversationId: convoId, candidate: ev.candidate });
    };
    const offer = await peerConnection.createOffer();
    await peerConnection.setLocalDescription(offer);
    wsSend({ type: 'call_offer', conversationId: convoId, kind, sdp: offer });
    $('call-status-text').textContent = 'Ringing...';
  } catch {
    $('call-status-text').textContent = 'Ringing...';
  }
}

function handleIncomingCallOffer(msg) {
  pendingIncomingCall = msg;
  $('incoming-caller-name').textContent = msg.senderName || 'Someone';
  $('incoming-call-kind').textContent = msg.kind === 'video' ? 'Incoming video call...' : 'Incoming voice call...';
  $('incoming-call-popup').classList.remove('hidden');
}

async function acceptIncomingCall() {
  if (!pendingIncomingCall) return;
  const offerMsg = pendingIncomingCall;
  pendingIncomingCall = null;
  $('incoming-call-popup').classList.add('hidden');
  activeCallConvoId = offerMsg.conversationId;
  $('call-peer-name').textContent = offerMsg.senderName || 'Caller';
  $('call-status-text').textContent = 'Connecting...';
  $('call-modal').classList.remove('hidden');

  try {
    if (navigator.mediaDevices?.getUserMedia) {
      localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: offerMsg.kind === 'video' });
      $('local-video').srcObject = localStream;
    }
    peerConnection = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
    if (localStream) localStream.getTracks().forEach((track) => peerConnection.addTrack(track, localStream));
    peerConnection.ontrack = (ev) => {
      $('remote-video').srcObject = ev.streams[0];
      $('call-status-text').textContent = 'Connected';
    };
    peerConnection.onicecandidate = (ev) => {
      if (ev.candidate) wsSend({ type: 'ice_candidate', conversationId: activeCallConvoId, candidate: ev.candidate });
    };
    await peerConnection.setRemoteDescription(new RTCSessionDescription(offerMsg.sdp));
    const answer = await peerConnection.createAnswer();
    await peerConnection.setLocalDescription(answer);
    wsSend({ type: 'call_answer', conversationId: activeCallConvoId, sdp: answer });
    $('call-status-text').textContent = 'Connected';
  } catch {
    showToast('Call error', 'Could not establish WebRTC connection.');
    endCall(true);
  }
}

function endCall(notifyPeer = true) {
  if (notifyPeer && activeCallConvoId) {
    wsSend({ type: 'call_end', conversationId: activeCallConvoId });
  }
  if (peerConnection) {
    peerConnection.close();
    peerConnection = null;
  }
  if (localStream) {
    localStream.getTracks().forEach((t) => t.stop());
    localStream = null;
  }
  $('local-video').srcObject = null;
  $('remote-video').srcObject = null;
  $('call-modal').classList.add('hidden');
  $('mute-audio-btn').classList.remove('danger');
  $('mute-video-btn').classList.remove('danger');
  activeCallConvoId = null;
}

// ── Notifications, Logout & QR Code ──────────────────────────────────────────
function showNotifications() {
  const body = state.notifications.length
    ? state.notifications.map((n) => {
        const sender = n.fromUserId ? state.users.find((u) => u.id === n.fromUserId) : null;
        const canAct = n.type === 'friend_request' && sender?.friendStatus === 'pending';
        return `
          <div class="notification-row ${n.read ? '' : 'unread'}">
            <div>${escapeHtml(n.text)}</div>
            <small>${escapeHtml(formatTime(n.createdAt))}</small>
            ${canAct ? `
              <div class="notif-inline-actions" data-notif-user="${escapeAttr(sender.id)}">
                <button class="solid-btn" type="button" data-nact="accept">Accept &amp; Chat</button>
                <button class="soft-btn" type="button" data-nact="decline">Decline</button>
              </div>` : ''}
          </div>`;
      }).join('')
    : '<div class="empty-list">No notifications.</div>';
  openActionModal('Notifications', `${body}<button class="solid-btn full" type="button" id="mark-read-btn">Mark all read</button>`);
  $('action-modal-body').querySelectorAll('[data-nact]').forEach((btn) => {
    btn.onclick = async () => {
      const uid = btn.closest('[data-notif-user]').dataset.notifUser;
      closeActionModal();
      if (btn.dataset.nact === 'accept') await acceptFriend(uid, true);
      else await declineFriend(uid);
    };
  });
  $('mark-read-btn').onclick = async () => {
    await api('/api/notifications/read', { method: 'POST' });
    state.notifications.forEach((n) => { n.read = true; });
    updateNotificationDot();
    closeActionModal();
  };
}

function showLogout() {
  openActionModal('Log out', `
    <p class="modal-copy">You will be signed out of Nexus on this browser.</p>
    <div class="modal-actions">
      <button class="soft-btn" type="button" id="cancel-logout">Cancel</button>
      <button class="solid-btn danger" type="button" id="confirm-logout">Log out</button>
    </div>`);
  $('cancel-logout').onclick = closeActionModal;
  $('confirm-logout').onclick = async () => {
    await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
    localStorage.removeItem('nexus_token');
    state.token = null;
    if (state.ws) {
      state.ws.onclose = null;
      state.ws.close();
    }
    closeActionModal();
    state.activeConvoId = null;
    showAuth();
  };
}

function setActiveNav(view) {
  state.currentView = view;
  $$('.nav-item').forEach((n) => n.classList.toggle('active', n.dataset.view === view));
}

function openQRModal() {
  $('qr-modal').classList.remove('hidden');
  switchQRTab('my-code');
}

function closeQRModal() {
  $('qr-modal').classList.add('hidden');
  if (html5QrcodeScanner) {
    html5QrcodeScanner.clear().catch(() => {});
    html5QrcodeScanner = null;
  }
}

function switchQRTab(tabId) {
  $$('.qr-tabs .tab').forEach((t) => t.classList.toggle('active', t.dataset.qrTab === tabId));
  $$('.qr-view').forEach((v) => v.classList.add('hidden'));
  $(`qr-${tabId}-view`).classList.remove('hidden');

  if (tabId === 'my-code') {
    if (html5QrcodeScanner) {
      html5QrcodeScanner.clear().catch(() => {});
      html5QrcodeScanner = null;
    }
    if (window.QRious && state.me) {
      new QRious({ element: $('my-qr-canvas'), value: `nexus_add_friend:${state.me.id}`, size: 200 });
    }
  } else if (tabId === 'scan-code' && !html5QrcodeScanner && window.Html5QrcodeScanner) {
    html5QrcodeScanner = new Html5QrcodeScanner('qr-reader', { fps: 10, qrbox: { width: 220, height: 220 } }, false);
    html5QrcodeScanner.render(async (decodedText) => {
      if (!decodedText.startsWith('nexus_add_friend:')) {
        showToast('QR Code', 'Invalid Nexus QR code.');
        return;
      }
      const userId = decodedText.split(':')[1];
      closeQRModal();
      if (userId === state.me.id) return showToast('QR Code', 'You cannot add yourself.');
      await requestFriend(userId);
    }, () => {});
  }
}

// ── Reply Context & Main Event Listeners ─────────────────────────────────────
function setReplyContext(msgId) {
  const msg = state.messages[state.activeConvoId]?.find((m) => m.id === msgId);
  if (!msg) return;
  const convo = state.conversations.find((c) => c.id === state.activeConvoId);
  const sender = msg.senderId === state.me.id
    ? state.me
    : (state.users.find((u) => u.id === msg.senderId) || convo?.participants?.find((u) => u.id === msg.senderId) || convo?.user);
  const name = sender?.name || 'Someone';
  state.replyingTo = { id: msg.id, name, text: msg.text || msg.attachment?.name || 'Attachment' };
  $('reply-name').textContent = name;
  $('reply-text').textContent = state.replyingTo.text;
  $('reply-context').classList.remove('hidden');
  $('message-input').focus();
}

function clearReplyContext() {
  state.replyingTo = null;
  $('reply-context').classList.add('hidden');
}

function setupEventListeners() {
  if (setupEventListeners.ready) return;
  setupEventListeners.ready = true;

  // Theme & Global Search
  $('theme-toggle-btn').onclick = toggleTheme;
  $('global-search-input').addEventListener('input', (e) => {
    state.searchQuery = e.target.value;
    renderConversationList();
  });

  // Send & Typing indicator
  $('send-btn').onclick = sendMessage;
  $('message-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendMessage();
    }
  });
  $('message-input').addEventListener('input', () => {
    emitTypingState($('message-input').value.trim().length > 0);
    clearTimeout(state.typingTimer);
    state.typingTimer = setTimeout(() => emitTypingState(false), 2200);
  });

  // Event delegation for message actions & image lightbox
  $('messages-area').addEventListener('click', (e) => {
    const img = e.target.closest('.msg-attachment-img');
    if (img) {
      openLightbox(img.dataset.lightboxTitle, img.src);
      return;
    }
    const btn = e.target.closest('[data-msg-action]');
    if (!btn) return;
    const row = btn.closest('.msg-row');
    const msgId = row?.dataset.id;
    if (!msgId) return;
    const action = btn.dataset.msgAction;
    if (action === 'react') {
      e.stopPropagation();
      toggleReactionMenu(btn, msgId);
    } else if (action === 'reply') {
      setReplyContext(msgId);
    } else if (action === 'delete') {
      deleteMessage(msgId);
    }
  });

  // Reaction bar delegation
  $('reaction-bar').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-emoji]');
    if (btn) reactToMessage(btn.dataset.emoji);
  });

  // File / Photo attachments
  $('photo-btn').onclick = () => $('photo-file-input').click();
  $('attach-btn').onclick = () => $('doc-file-input').click();
  $('photo-file-input').onchange = (e) => handleFileSelection(e.target.files[0]);
  $('doc-file-input').onchange = (e) => handleFileSelection(e.target.files[0]);
  $('clear-attachment-btn').onclick = clearPendingAttachment;

  // Close / Back / Archive / Info Panel
  const closeChat = () => {
    state.activeConvoId = null;
    $('chat-empty').classList.remove('hidden');
    $('chat-active').classList.add('hidden');
    $('info-panel').classList.add('hidden');
    $('chat-window').classList.remove('mobile-open');
    clearReplyContext();
    clearPendingAttachment();
    renderConversationList();
  };
  $('close-chat').onclick = closeChat;
  $('mobile-back-btn').onclick = closeChat;
  $('archive-chat-btn').onclick = toggleArchiveActiveChat;
  $('toggle-info-btn').onclick = () => {
    if (window.innerWidth <= 1180) {
      $('info-panel').classList.toggle('force-open');
      $('info-panel').classList.remove('hidden');
      renderInfoPanel(state.activeConvoId);
    } else {
      state.infoPanelOpen = !state.infoPanelOpen;
      renderInfoPanel(state.activeConvoId);
    }
  };

  // Shared Files category filter in Right Panel
  $$('.shared-cat-card').forEach((card) => {
    card.onclick = () => {
      $$('.shared-cat-card').forEach((c) => c.classList.remove('active'));
      card.classList.add('active');
      state.fileFilter = card.dataset.fileFilter === 'all' ? 'photo' : card.dataset.fileFilter;
      renderInfoPanel(state.activeConvoId);
    };
  });

  $('close-reply-btn').onclick = clearReplyContext;

  // Scoped Inbox Tabs (no longer clobbers QR tabs!)
  $$('.inbox-tabs .tab').forEach((tab) => {
    tab.onclick = () => {
      $$('.inbox-tabs .tab').forEach((t) => t.classList.remove('active'));
      tab.classList.add('active');
      state.activeTab = tab.dataset.tab;
      renderConversationList();
    };
  });

  // Nav & Sidebar
  $$('.nav-item').forEach((item) => {
    item.onclick = () => {
      setActiveNav(item.dataset.view);
      renderUtilityView(item.dataset.view);
    };
  });
  $('collapse-sidebar').onclick = () => $('sidebar').classList.toggle('collapsed');
  $('compact-toggle-btn').onclick = () => {
    $('conversation-list').classList.toggle('compact-list');
    showToast('Inbox layout', $('conversation-list').classList.contains('compact-list') ? 'Compact view enabled.' : 'Comfortable view enabled.');
  };

  // Add Friend Modal & Instant Invite Link
  $('add-friend-btn').onclick = openAddFriendModal;
  $('close-add-friend-modal').onclick = closeAddFriendModal;
  $('add-friend-modal').onclick = (e) => { if (e.target === $('add-friend-modal')) closeAddFriendModal(); };
  $('quick-add-form').onsubmit = async (e) => {
    e.preventDefault();
    const identifier = $('quick-add-input').value.trim();
    const fb = $('quick-add-feedback');
    if (!identifier) return;
    $('quick-add-submit').disabled = true;
    try {
      const res = await api('/api/friends/add-by-identifier', {
        method: 'POST',
        body: JSON.stringify({ identifier }),
      });
      const data = await res.json();
      fb.classList.remove('hidden', 'ok', 'err');
      if (!res.ok) {
        fb.classList.add('err');
        fb.textContent = data.error || 'Could not add friend.';
        return;
      }
      if (data.user) upsertUser(data.user);
      $('quick-add-input').value = '';
      if (data.status === 'friends') {
        fb.classList.add('ok');
        fb.textContent = `Connected with ${data.user.name}! Opening chat...`;
        await loadConversations();
        renderPendingRequestsBanner();
        setTimeout(() => {
          closeAddFriendModal();
          if (data.conversation) openConversation(data.conversation.id);
        }, 500);
      } else {
        fb.classList.add('ok');
        fb.textContent = `Friend request sent to ${data.user.name} (@${data.user.username})!`;
      }
    } finally {
      $('quick-add-submit').disabled = false;
    }
  };
  $('copy-invite-btn').onclick = async () => {
    const url = getMyInviteUrl();
    try {
      await navigator.clipboard.writeText(url);
      showToast('Invite link copied', 'Send it to your friend — they connect automatically!');
    } catch {
      $('my-invite-link').select();
      document.execCommand('copy');
      showToast('Invite link copied', 'Send it to your friend!');
    }
  };
  $('native-share-invite-btn').onclick = async () => {
    const url = getMyInviteUrl();
    if (navigator.share) {
      await navigator.share({ title: 'Chat with me on Nexus', text: 'Tap to add me on Nexus Chat:', url }).catch(() => {});
    } else {
      await navigator.clipboard?.writeText(url).catch(() => {});
      showToast('Link copied', 'Paste it in WhatsApp, Telegram, or SMS to invite your friend!');
    }
  };
  $('open-qr-from-add-btn').onclick = () => {
    closeAddFriendModal();
    openQRModal();
  };

  // Modals
  $('new-chat-btn').onclick = openNewChatModal;
  $('close-modal').onclick = closeNewChatModal;
  $('new-chat-modal').onclick = (e) => { if (e.target === $('new-chat-modal')) closeNewChatModal(); };
  $('modal-search').oninput = (e) => renderUserList(e.target.value);
  $('create-group-btn').onclick = openGroupComposer;

  $('qr-btn').onclick = openQRModal;
  $('close-qr-modal').onclick = closeQRModal;
  $('qr-modal').onclick = (e) => { if (e.target === $('qr-modal')) closeQRModal(); };
  $$('.qr-tabs .tab').forEach((tab) => { tab.onclick = () => switchQRTab(tab.dataset.qrTab); });

  $('emoji-btn').onclick = (e) => {
    e.stopPropagation();
    $('emoji-picker').classList.toggle('hidden');
  };

  // Calls
  $('video-call-btn').onclick = () => state.activeConvoId && startCall(state.activeConvoId, 'video');
  $('voice-call-btn').onclick = () => state.activeConvoId && startCall(state.activeConvoId, 'voice');
  $('end-call-btn').onclick = () => endCall(true);
  $('accept-call-btn').onclick = acceptIncomingCall;
  $('reject-call-btn').onclick = () => {
    if (pendingIncomingCall) {
      wsSend({ type: 'call_reject', conversationId: pendingIncomingCall.conversationId });
      pendingIncomingCall = null;
    }
    $('incoming-call-popup').classList.add('hidden');
  };
  $('mute-audio-btn').onclick = () => {
    const track = localStream?.getAudioTracks()[0];
    if (track) {
      track.enabled = !track.enabled;
      $('mute-audio-btn').classList.toggle('danger', !track.enabled);
    }
  };
  $('mute-video-btn').onclick = () => {
    const track = localStream?.getVideoTracks()[0];
    if (track) {
      track.enabled = !track.enabled;
      $('mute-video-btn').classList.toggle('danger', !track.enabled);
    }
  };

  // Header & Profile actions
  $('group-manage-btn').onclick = openGroupManager;
  $('notif-btn').onclick = showNotifications;
  $('sidebar-logout-btn').onclick = showLogout;
  $('sidebar-profile-btn').onclick = () => showProfile(state.me.id);
  $('user-chip').onclick = () => showProfile(state.me.id);
  $('action-modal').onclick = (e) => { if (e.target === $('action-modal')) closeActionModal(); };
  $('close-action-modal').onclick = closeActionModal;

  document.addEventListener('click', (e) => {
    if (!e.target.closest('#emoji-picker') && !e.target.closest('#emoji-btn')) {
      $('emoji-picker').classList.add('hidden');
    }
    if (!e.target.closest('#reaction-bar') && !e.target.closest('[data-msg-action="react"]')) {
      $('reaction-bar').classList.add('hidden');
    }
  });
}

// ── Boot ─────────────────────────────────────────────────────────────────────
init();
