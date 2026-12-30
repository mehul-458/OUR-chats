const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const { v4: uuidv4 } = require('uuid');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');
const { OAuth2Client } = require('google-auth-library');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server, maxPayload: 2 * 1024 * 1024 });

app.disable('x-powered-by');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'nexus-db.json');
const IS_PRODUCTION = process.env.NODE_ENV === 'production';
const RAW_GOOGLE_CLIENT_ID = (process.env.GOOGLE_CLIENT_ID || '').trim();
const GOOGLE_AUTH_ENABLED = Boolean(
  RAW_GOOGLE_CLIENT_ID && RAW_GOOGLE_CLIENT_ID !== 'YOUR_GOOGLE_CLIENT_ID'
);
const googleClient = GOOGLE_AUTH_ENABLED ? new OAuth2Client(RAW_GOOGLE_CLIENT_ID) : null;

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const OTP_TTL_MS = 10 * 60 * 1000; // 10 minutes
const RESET_TOKEN_TTL_MS = 5 * 60 * 1000; // 5 minutes
const MAX_ATTACHMENT_BYTES = 1.5 * 1024 * 1024; // 1.5 MB
const ALLOWED_REACTIONS = new Set(['👍', '❤️', '😂', '😮', '😢', '🙏', '🔥', '🎉', '💯']);

// ── Security Headers Middleware ──────────────────────────────────────────────
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(), payment=()');
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "script-src 'self' https://accounts.google.com https://cdnjs.cloudflare.com https://unpkg.com",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://accounts.google.com",
      "font-src 'self' https://fonts.gstatic.com data:",
      "img-src 'self' data: https: blob:",
      "connect-src 'self' ws: wss: https://accounts.google.com",
      "frame-src https://accounts.google.com",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    ].join('; ')
  );
  next();
});

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json({ limit: '2mb' }));

// Strip prototype-pollution keys from JSON request bodies
function stripDangerousKeys(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(stripDangerousKeys);
  const clean = {};
  for (const key of Object.keys(obj)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    clean[key] = stripDangerousKeys(obj[key]);
  }
  return clean;
}

app.use((req, res, next) => {
  if (req.body && typeof req.body === 'object') {
    req.body = stripDangerousKeys(req.body);
  }
  next();
});

// ── Sliding-Window Rate Limiter (Brute-Force Protection) ─────────────────────
const rateBuckets = new Map();

function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) return fwd.split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}

function createRateLimiter({ windowMs, max, keyFn, message }) {
  return (req, res, next) => {
    const now = Date.now();
    const key = keyFn(req);
    let entry = rateBuckets.get(key);
    if (!entry || now > entry.resetAt) {
      entry = { count: 0, resetAt: now + windowMs };
      rateBuckets.set(key, entry);
    }
    entry.count += 1;
    if (entry.count > max) {
      const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      return res.status(429).json({
        error: message || `Too many attempts. Try again in ${retryAfterSec}s.`,
        retryAfter: retryAfterSec,
      });
    }
    next();
  };
}

// Periodically prune expired rate buckets & sessions
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of rateBuckets.entries()) {
    if (now > entry.resetAt) rateBuckets.delete(key);
  }
  for (const [token, session] of sessions.entries()) {
    if (now > session.expiresAt) sessions.delete(token);
  }
  for (const [key, record] of passwordResets.entries()) {
    if (now > record.expiresAt) passwordResets.delete(key);
  }
}, 60 * 1000).unref();

const loginLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 8,
  keyFn: (req) => `login:${getClientIp(req)}:${String(req.body?.email || '').trim().toLowerCase()}`,
  message: 'Too many login attempts. Please wait before trying again.',
});

const registerLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 6,
  keyFn: (req) => `register:${getClientIp(req)}`,
  message: 'Too many account creation attempts. Please wait a few minutes.',
});

const forgotLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 6,
  keyFn: (req) => `forgot:${getClientIp(req)}`,
  message: 'Too many password reset requests. Please try again later.',
});

const apiLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 160,
  keyFn: (req) => `api:${getClientIp(req)}`,
  message: 'Rate limit exceeded. Slow down a moment.',
});

app.use('/api', apiLimiter);

// ── In-Memory Stores (Persisted to JSON) ─────────────────────────────────────
const users = {};
const usersByEmail = new Map();
const usersByUsername = new Map();
const usersByPhone = new Map();
const sessions = new Map(); // token -> { userId, expiresAt }
const passwordResets = new Map(); // identifier -> { userId, otpHash, resetTokenHash, attempts, expiresAt }
const friendships = new Map();
const conversations = {};
const notifications = [];
const posts = [];
const stories = [];
const clients = new Map(); // ws -> { userId }

app.get('/healthz', (req, res) => {
  res.json({ ok: true });
});

app.get('/api/config', (req, res) => {
  res.json({
    googleAuthEnabled: GOOGLE_AUTH_ENABLED,
    googleClientId: GOOGLE_AUTH_ENABLED ? RAW_GOOGLE_CLIENT_ID : '',
    starterAccountsHint: !IS_PRODUCTION || process.env.SEED_STARTER_ACCOUNTS === 'true',
  });
});

// ── Helpers & Validation ─────────────────────────────────────────────────────
function stripControlChars(str) {
  return String(str || '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
}

function cleanText(str, maxLen = 2000) {
  return stripControlChars(str).trim().slice(0, maxLen);
}

function normalizePhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length === 10) return digits;
  if (digits.length > 10 && digits.length <= 15) return digits.slice(-10);
  return '';
}

function initials(name) {
  return String(name || '')
    .split(' ')
    .filter(Boolean)
    .map((w) => w[0])
    .join('')
    .slice(0, 2)
    .toUpperCase() || 'U';
}

function colorFromStr(str) {
  const colors = ['#2ea474', '#3b82f6', '#8b5cf6', '#ec4899', '#f59e0b', '#14b8a6', '#6366f1', '#ef4444', '#06b6d4', '#10b981'];
  let hash = 0;
  const value = String(str || 'user');
  for (let i = 0; i < value.length; i++) hash = value.charCodeAt(i) + ((hash << 5) - hash);
  return colors[Math.abs(hash) % colors.length];
}

function usernameFrom(name, email) {
  const base = (name || email || 'user')
    .toLowerCase()
    .replace(/@.*/, '')
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 18) || 'user';
  let candidate = base;
  let count = 2;
  while (usersByUsername.has(candidate)) {
    candidate = `${base}${count++}`;
  }
  return candidate;
}

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.pbkdf2Sync(String(password), salt, 100000, 64, 'sha512').toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  if (!stored || typeof stored !== 'string' || !stored.includes(':')) return false;
  const [salt, expectedHex] = stored.split(':');
  if (!salt || !expectedHex) return false;
  const derivedHex = crypto.pbkdf2Sync(String(password), salt, 100000, 64, 'sha512').toString('hex');
  const a = Buffer.from(derivedHex, 'hex');
  const b = Buffer.from(expectedHex, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function timingSafeHashEqual(rawValue, expectedSha256Hex) {
  const actual = crypto.createHash('sha256').update(String(rawValue)).digest();
  const expected = Buffer.from(String(expectedSha256Hex || ''), 'hex');
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function validateStrongPassword(password) {
  if (typeof password !== 'string' || password.length < 8) {
    return 'Password must be at least 8 characters long.';
  }
  if (!/[a-zA-Z]/.test(password) || !/[0-9]/.test(password)) {
    return 'Password must include at least one letter and one number.';
  }
  if (password.length > 128) {
    return 'Password is too long.';
  }
  return null;
}

function createSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, { userId, expiresAt: Date.now() + SESSION_TTL_MS });
  return token;
}

function getSessionUserId(token) {
  if (!token || typeof token !== 'string') return null;
  const session = sessions.get(token);
  if (!session) return null;
  if (Date.now() > session.expiresAt) {
    sessions.delete(token);
    return null;
  }
  return users[session.userId] ? session.userId : null;
}

function revokeUserSessions(userId) {
  for (const [token, session] of sessions.entries()) {
    if (session.userId === userId) sessions.delete(token);
  }
}

function sanitizeImageUrl(url) {
  const value = String(url || '').trim();
  if (!value) return '';
  if (/^https?:\/\/.{4,500}$/i.test(value)) {
    try {
      const parsed = new URL(value);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return value;
    } catch {
      return '';
    }
  }
  if (/^data:image\/(png|jpe?g|webp|gif);base64,[a-z0-9+/=]+$/i.test(value) && value.length < 500000) {
    return value;
  }
  return '';
}

// Strict attachment validator (blocks double extensions like selfie.jpg.php, SVG/HTML/JS/EXE)
const FORBIDDEN_EXT_RE = /\.(php|phtml|phar|exe|sh|bat|cmd|js|mjs|cjs|html|htm|svg|jsp|asp|aspx|cgi|pl|py|rb|dll|so|msi|scr)(\.|$)/i;
const ALLOWED_MIME_KINDS = {
  'image/png': 'photo',
  'image/jpeg': 'photo',
  'image/webp': 'photo',
  'image/gif': 'photo',
  'video/mp4': 'video',
  'video/webm': 'video',
  'application/pdf': 'doc',
  'text/plain': 'doc',
};

function sanitizeAttachment(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const rawName = path.basename(String(raw.name || 'file')).replace(/[^a-zA-Z0-9._ -]/g, '_').slice(0, 80);
  if (!rawName || FORBIDDEN_EXT_RE.test(rawName)) {
    throw new Error('Unsupported or unsafe file extension.');
  }
  const dataUrl = String(raw.dataUrl || '').trim();
  const match = dataUrl.match(/^data:([a-zA-Z0-9/+.-]+);base64,([A-Za-z0-9+/=]+)$/);
  if (!match) {
    throw new Error('Invalid attachment encoding.');
  }
  const mimeType = match[1].toLowerCase();
  const base64Body = match[2];
  const kind = ALLOWED_MIME_KINDS[mimeType];
  if (!kind) {
    throw new Error('File type not allowed. Use PNG, JPG, WebP, GIF, MP4, WebM, PDF, or TXT.');
  }
  const estimatedBytes = Math.floor((base64Body.length * 3) / 4);
  if (estimatedBytes > MAX_ATTACHMENT_BYTES) {
    throw new Error('Attachment exceeds the 1.5 MB limit.');
  }
  return {
    id: uuidv4(),
    kind,
    name: rawName,
    mimeType,
    size: estimatedBytes,
    dataUrl,
  };
}

function makeUser({ name, email, password, username, phone = '', photoUrl = '', bio = '' }) {
  const id = uuidv4();
  const normalizedEmail = email.trim().toLowerCase();
  const normalizedUsername = (username || usernameFrom(name, normalizedEmail))
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '')
    .slice(0, 24);
  const normalizedPhone = normalizePhone(phone);
  const user = {
    id,
    role: 'user', // Explicitly hardcoded — prevents privilege escalation via signup
    name: cleanText(name, 60),
    email: normalizedEmail,
    username: normalizedUsername,
    phone: normalizedPhone,
    bio: cleanText(bio, 160),
    photoUrl: sanitizeImageUrl(photoUrl),
    avatar: initials(name),
    color: colorFromStr(normalizedEmail),
    passwordHash: hashPassword(password),
    privacy: {
      showOnline: true,
      readReceipts: true,
      friendAlerts: true,
      allowCalls: true,
    },
    online: false,
    createdAt: Date.now(),
  };
  users[id] = user;
  usersByEmail.set(user.email, id);
  usersByUsername.set(user.username, id);
  if (user.phone) usersByPhone.set(user.phone, id);
  return user;
}

function seedUser(name, email, password, phone = '', bio = '') {
  return makeUser({ name, email, password, phone, bio });
}

function pairKey(a, b) {
  return [a, b].sort().join('-');
}

function getFriendship(a, b) {
  return friendships.get(pairKey(a, b));
}

function getFriendStatus(userId, otherId) {
  const link = getFriendship(userId, otherId);
  if (!link) return 'none';
  if (link.status === 'accepted') return 'friends';
  if (link.requesterId === userId) return 'requested';
  return 'pending';
}

function publicUser(user, viewerId) {
  if (!user) {
    return {
      id: 'unknown',
      name: 'Deleted User',
      username: 'deleted',
      bio: '',
      photoUrl: '',
      avatar: 'DU',
      color: '#64748b',
      online: false,
      friendStatus: 'none',
    };
  }
  const isMe = user.id === viewerId;
  const showOnline = user.privacy?.showOnline !== false;
  const data = {
    id: user.id,
    name: user.name,
    username: user.username,
    bio: user.bio || '',
    photoUrl: user.photoUrl || '',
    avatar: user.avatar,
    color: user.color,
    online: isMe ? user.online : (showOnline && user.online),
    friendStatus: isMe ? 'me' : getFriendStatus(viewerId, user.id),
  };
  if (isMe) {
    data.email = user.email;
    data.phone = user.phone || '';
    data.privacy = user.privacy || {
      showOnline: true,
      readReceipts: true,
      friendAlerts: true,
      allowCalls: true,
    };
  }
  return data;
}

function requireAuth(req, res, next) {
  const header = req.get('authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  const userId = getSessionUserId(token);
  if (!userId) return res.status(401).json({ error: 'Session expired or invalid. Please log in.' });
  req.token = token;
  req.userId = userId;
  next();
}

function findConversation(a, b) {
  return Object.values(conversations).find(
    (c) => c.type !== 'group' && c.participants.length === 2 && c.participants.includes(a) && c.participants.includes(b)
  );
}

function ensureConversation(a, b) {
  let convo = findConversation(a, b);
  if (convo) return convo;
  const id = pairKey(a, b);
  convo = { id, type: 'direct', participants: [a, b], archivedBy: [], messages: [], createdAt: Date.now() };
  conversations[id] = convo;
  return convo;
}

function ensureUserDefaults(user) {
  user.role = user.role || 'user';
  user.username = user.username || usernameFrom(user.name, user.email);
  user.phone = normalizePhone(user.phone || '');
  user.bio = user.bio || '';
  user.photoUrl = user.photoUrl || '';
  user.avatar = user.avatar || initials(user.name);
  user.color = user.color || colorFromStr(user.email || user.id);
  user.privacy = {
    showOnline: user.privacy?.showOnline !== false,
    readReceipts: user.privacy?.readReceipts !== false,
    friendAlerts: user.privacy?.friendAlerts !== false,
    allowCalls: user.privacy?.allowCalls !== false,
  };
}

function saveDatabase() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const data = {
    users,
    friendships: Array.from(friendships.entries()),
    conversations,
    notifications,
    posts,
    stories,
  };
  const tmpFile = `${DATA_FILE}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(data, null, 2));
  fs.renameSync(tmpFile, DATA_FILE);
}

function loadDatabase() {
  if (!fs.existsSync(DATA_FILE)) return false;
  try {
    const data = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    Object.assign(users, data.users || {});
    Object.values(users).forEach((user) => {
      ensureUserDefaults(user);
      user.online = false;
      usersByEmail.set(user.email, user.id);
      usersByUsername.set(user.username, user.id);
      if (user.phone) usersByPhone.set(user.phone, user.id);
    });

    (data.friendships || []).forEach(([key, value]) => friendships.set(key, value));
    Object.assign(conversations, data.conversations || {});
    Object.values(conversations).forEach((convo) => {
      convo.type = convo.type || (convo.participants?.length > 2 ? 'group' : 'direct');
      convo.name = convo.name || '';
      convo.archivedBy = convo.archivedBy || [];
      convo.createdAt = convo.createdAt || Date.now();
      convo.messages = convo.messages || [];
    });
    notifications.push(...(data.notifications || []));
    posts.push(...(data.posts || []));
    stories.push(...(data.stories || []));
    return true;
  } catch (err) {
    console.error('Failed to load database:', err);
    return false;
  }
}

function seedDatabase() {
  const rona = seedUser('Rona Zepri', 'rona@example.com', 'password', '9876543210', 'Product Designer · Building clean interfaces');
  const fabio = seedUser('Fabio Gramer', 'fabio@example.com', 'password', '9876543211', 'Full-Stack Engineer & Realtime Systems');
  const maya = seedUser('Maya Kapoor', 'maya@example.com', 'password', '9876543212', 'UI/UX Strategist · Bengaluru');

  friendships.set(pairKey(rona.id, fabio.id), {
    requesterId: rona.id,
    addresseeId: fabio.id,
    status: 'accepted',
    createdAt: Date.now(),
  });
  friendships.set(pairKey(maya.id, rona.id), {
    requesterId: maya.id,
    addresseeId: rona.id,
    status: 'pending',
    createdAt: Date.now() - 600000,
  });
  ensureConversation(rona.id, fabio.id).messages.push(
    {
      id: uuidv4(),
      senderId: fabio.id,
      text: 'Hey Rona! The upgraded secure chat and dual-theme UI are live.',
      timestamp: Date.now() - 300000,
      type: 'text',
      readBy: [fabio.id],
      deliveredTo: [fabio.id],
    },
    {
      id: uuidv4(),
      senderId: rona.id,
      text: 'Looks super crisp! Love the light & dark toggle and shared files panel.',
      timestamp: Date.now() - 240000,
      type: 'text',
      readBy: [rona.id],
      deliveredTo: [rona.id],
    }
  );
  posts.unshift({
    id: uuidv4(),
    userId: fabio.id,
    text: 'First public post on Nexus. Add friends, create groups, share files, and chat live.',
    imageUrl: '',
    likes: [],
    createdAt: Date.now() - 120000,
  });
  stories.unshift({
    id: uuidv4(),
    userId: maya.id,
    text: 'New dark & light emerald UI is live.',
    imageUrl: '',
    createdAt: Date.now() - 90000,
  });
  notifications.unshift({
    id: uuidv4(),
    userId: rona.id,
    read: false,
    createdAt: Date.now(),
    type: 'friend_request',
    fromUserId: maya.id,
    text: 'Maya Kapoor sent you a friend request.',
  });
  saveDatabase();
}

function pushNotification(userId, note) {
  const user = users[userId];
  if (note.type === 'friend_request' && user?.privacy?.friendAlerts === false) return null;
  const notification = { id: uuidv4(), userId, read: false, createdAt: Date.now(), ...note };
  notifications.unshift(notification);
  broadcastToUser(userId, { type: 'notification', notification });
  return notification;
}

function conversationSummary(convo, viewerId) {
  const archived = (convo.archivedBy || []).includes(viewerId);
  const lastMsg = convo.messages[convo.messages.length - 1] || null;
  const unreadCount = convo.messages.filter(
    (m) => m.senderId !== viewerId && !(m.readBy || []).includes(viewerId)
  ).length;

  if (convo.type === 'group') {
    return {
      id: convo.id,
      isGroup: true,
      archived,
      name: convo.name,
      user: {
        id: convo.id,
        name: convo.name,
        username: 'group',
        bio: `${convo.participants.length} members in this group`,
        avatar: initials(convo.name) || 'GR',
        color: '#2ea474',
        online: true,
      },
      participants: convo.participants.filter((id) => users[id]).map((id) => publicUser(users[id], viewerId)),
      lastMessage: lastMsg,
      unreadCount,
      timestamp: lastMsg ? lastMsg.timestamp : convo.createdAt || Date.now(),
    };
  }

  const otherId = convo.participants.find((p) => p !== viewerId);
  return {
    id: convo.id,
    isGroup: false,
    archived,
    user: publicUser(users[otherId], viewerId),
    lastMessage: lastMsg,
    unreadCount,
    timestamp: lastMsg ? lastMsg.timestamp : convo.createdAt || Date.now(),
  };
}

function broadcastToUser(userId, data) {
  const str = JSON.stringify(data);
  wss.clients.forEach((client) => {
    const meta = clients.get(client);
    if (client.readyState === WebSocket.OPEN && meta?.userId === userId) {
      client.send(str);
    }
  });
}

function broadcastToConversation(convo, data, excludeUserId = null) {
  convo.participants.forEach((userId) => {
    if (userId !== excludeUserId) broadcastToUser(userId, data);
  });
}

function broadcastPresence(userId) {
  const target = users[userId];
  if (!target) return;
  Object.keys(users).forEach((viewerId) => {
    if (viewerId !== userId) {
      broadcastToUser(viewerId, { type: 'presence', user: publicUser(target, viewerId) });
    }
  });
}

if (!loadDatabase()) {
  if (IS_PRODUCTION && process.env.SEED_STARTER_ACCOUNTS !== 'true') {
    saveDatabase();
  } else {
    seedDatabase();
  }
}

// ── Auth Routes ──────────────────────────────────────────────────────────────
app.post('/api/auth/google', loginLimiter, async (req, res) => {
  if (!GOOGLE_AUTH_ENABLED || !googleClient) {
    return res.status(503).json({ error: 'Google Sign-In is not configured on this server.' });
  }
  const { credential } = req.body;
  if (!credential || typeof credential !== 'string') {
    return res.status(400).json({ error: 'Missing Google credential.' });
  }

  try {
    const ticket = await googleClient.verifyIdToken({
      idToken: credential,
      audience: RAW_GOOGLE_CLIENT_ID,
    });
    const payload = ticket.getPayload();
    if (!payload?.email || !payload.email_verified) {
      return res.status(401).json({ error: 'Google email must be verified.' });
    }

    const normalizedEmail = payload.email.trim().toLowerCase();
    let userId = usersByEmail.get(normalizedEmail);
    let user;

    if (userId) {
      user = users[userId];
    } else {
      user = makeUser({
        name: payload.name || 'Google User',
        email: normalizedEmail,
        username: usernameFrom(payload.name, normalizedEmail),
        password: crypto.randomBytes(32).toString('hex'),
        photoUrl: payload.picture || '',
      });
    }

    user.online = true;
    saveDatabase();

    const token = createSession(user.id);
    broadcastPresence(user.id);
    res.json({ token, user: publicUser(user, user.id) });
  } catch (error) {
    console.error('Google Auth Error:', error.message);
    res.status(401).json({ error: 'Invalid Google credential.' });
  }
});

app.post('/api/auth/register', registerLimiter, (req, res) => {
  const name = cleanText(req.body.name, 60);
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  const rawUsername = String(req.body.username || '').trim();
  const phone = normalizePhone(req.body.phone || '');

  if (!name || !email || !password) {
    return res.status(400).json({ error: 'Name, email, and password are required.' });
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 120) {
    return res.status(400).json({ error: 'Enter a valid email address.' });
  }
  const pwdError = validateStrongPassword(password);
  if (pwdError) return res.status(400).json({ error: pwdError });

  const normalizedUsername = (rawUsername || usernameFrom(name, email))
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '')
    .slice(0, 24);

  if (normalizedUsername.length < 3) {
    return res.status(400).json({ error: 'Username must be at least 3 characters (letters, numbers, underscores).' });
  }
  if (usersByEmail.has(email)) return res.status(409).json({ error: 'That email already has an account.' });
  if (usersByUsername.has(normalizedUsername)) return res.status(409).json({ error: 'That username is already taken.' });
  if (phone && usersByPhone.has(phone)) return res.status(409).json({ error: 'That phone number is already registered.' });

  const user = makeUser({ name, email, username: normalizedUsername, phone, password });
  user.online = true;
  saveDatabase();

  const token = createSession(user.id);
  broadcastPresence(user.id);
  res.status(201).json({ token, user: publicUser(user, user.id) });
});

app.post('/api/auth/login', loginLimiter, (req, res) => {
  const identifier = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');

  if (!identifier || !password) {
    return res.status(400).json({ error: 'Enter your email (or username) and password.' });
  }

  const userId = usersByEmail.get(identifier) || usersByUsername.get(identifier.replace(/^@/, ''));
  const user = userId ? users[userId] : null;

  // Constant-time dummy check when user does not exist to prevent timing enumeration
  const valid = user
    ? verifyPassword(password, user.passwordHash)
    : verifyPassword(password, '00000000000000000000000000000000:' + '0'.repeat(128));

  if (!user || !valid) {
    return res.status(401).json({ error: 'Email or password is incorrect.' });
  }

  // Clear login rate-limit bucket on successful login
  rateBuckets.delete(`login:${getClientIp(req)}:${identifier}`);

  user.online = true;
  const token = createSession(user.id);
  broadcastPresence(user.id);
  res.json({ token, user: publicUser(user, user.id) });
});

app.post('/api/auth/forgot/request', forgotLimiter, (req, res) => {
  const rawIdentifier = String(req.body.identifier || req.body.phone || '').trim().toLowerCase();
  if (!rawIdentifier) {
    return res.status(400).json({ error: 'Enter your registered email or 10-digit phone number.' });
  }

  const phone = normalizePhone(rawIdentifier);
  const userId = usersByEmail.get(rawIdentifier) || (phone ? usersByPhone.get(phone) : null);

  if (!userId || !users[userId]) {
    // Avoid user enumeration in production
    return res.json({
      ok: true,
      message: 'If an account matches those details, a 6-digit verification code has been generated.',
    });
  }

  const otp = String(crypto.randomInt(100000, 1000000));
  passwordResets.set(rawIdentifier, {
    userId,
    otpHash: sha256(otp),
    resetTokenHash: null,
    attempts: 0,
    expiresAt: Date.now() + OTP_TTL_MS,
  });

  const response = {
    ok: true,
    message: 'A 6-digit verification code has been generated (valid for 10 minutes).',
  };
  if (!IS_PRODUCTION) {
    response.devOtp = otp;
  }
  res.json(response);
});

app.post('/api/auth/forgot/verify', forgotLimiter, (req, res) => {
  const rawIdentifier = String(req.body.identifier || req.body.phone || '').trim().toLowerCase();
  const otp = String(req.body.otp || '').trim();
  const record = passwordResets.get(rawIdentifier);

  if (!record || Date.now() > record.expiresAt) {
    passwordResets.delete(rawIdentifier);
    return res.status(400).json({ error: 'Verification code expired or invalid. Request a new code.' });
  }

  record.attempts += 1;
  if (record.attempts > 5) {
    passwordResets.delete(rawIdentifier);
    return res.status(429).json({ error: 'Too many invalid OTP attempts. Request a new code.' });
  }

  if (!timingSafeHashEqual(otp, record.otpHash)) {
    return res.status(401).json({ error: 'Invalid verification code.' });
  }

  const resetToken = crypto.randomBytes(32).toString('hex');
  record.resetTokenHash = sha256(resetToken);
  record.otpHash = ''; // Burn OTP after single use
  record.expiresAt = Date.now() + RESET_TOKEN_TTL_MS;

  res.json({ ok: true, resetToken });
});

app.post('/api/auth/forgot/reset', forgotLimiter, (req, res) => {
  const rawIdentifier = String(req.body.identifier || req.body.phone || '').trim().toLowerCase();
  const resetToken = String(req.body.resetToken || '').trim();
  const newPassword = String(req.body.newPassword || '');

  const record = passwordResets.get(rawIdentifier);
  if (!record || !record.resetTokenHash || Date.now() > record.expiresAt) {
    passwordResets.delete(rawIdentifier);
    return res.status(400).json({ error: 'Reset session expired. Please start over.' });
  }
  if (!timingSafeHashEqual(resetToken, record.resetTokenHash)) {
    return res.status(401).json({ error: 'Invalid reset token.' });
  }

  const pwdError = validateStrongPassword(newPassword);
  if (pwdError) return res.status(400).json({ error: pwdError });

  const user = users[record.userId];
  if (!user) return res.status(404).json({ error: 'Account not found.' });

  user.passwordHash = hashPassword(newPassword);
  revokeUserSessions(user.id);
  passwordResets.delete(rawIdentifier);
  saveDatabase();

  res.json({ ok: true, message: 'Password updated! You can now log in with your new password.' });
});

app.post('/api/auth/logout', requireAuth, (req, res) => {
  sessions.delete(req.token);
  const stillConnected = [...clients.values()].some((c) => c.userId === req.userId);
  users[req.userId].online = stillConnected;
  saveDatabase();
  broadcastPresence(req.userId);
  res.json({ ok: true });
});

// ── Profile & Privacy Routes ─────────────────────────────────────────────────
app.get('/api/me', requireAuth, (req, res) => {
  res.json(publicUser(users[req.userId], req.userId));
});

app.put('/api/me', requireAuth, (req, res) => {
  const user = users[req.userId];
  const name = cleanText(req.body.name, 60);
  const username = String(req.body.username || '').trim().toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 24);
  const bio = cleanText(req.body.bio, 160);
  const photoUrl = sanitizeImageUrl(req.body.photoUrl);
  const phone = normalizePhone(req.body.phone || '');

  if (!name) return res.status(400).json({ error: 'Display name is required.' });
  if (username.length < 3) return res.status(400).json({ error: 'Username must be at least 3 characters.' });

  const existingUserId = usersByUsername.get(username);
  if (existingUserId && existingUserId !== req.userId) {
    return res.status(409).json({ error: 'That username is already taken.' });
  }
  if (phone) {
    const existingPhoneOwner = usersByPhone.get(phone);
    if (existingPhoneOwner && existingPhoneOwner !== req.userId) {
      return res.status(409).json({ error: 'That phone number is already in use.' });
    }
  }

  usersByUsername.delete(user.username);
  if (user.phone) usersByPhone.delete(user.phone);

  user.name = name;
  user.username = username;
  user.bio = bio;
  user.photoUrl = photoUrl;
  user.phone = phone;
  user.avatar = initials(name);

  usersByUsername.set(user.username, user.id);
  if (user.phone) usersByPhone.set(user.phone, user.id);
  saveDatabase();
  broadcastPresence(user.id);
  res.json(publicUser(user, user.id));
});

app.put('/api/me/privacy', requireAuth, (req, res) => {
  const user = users[req.userId];
  user.privacy = {
    showOnline: Boolean(req.body.showOnline),
    readReceipts: Boolean(req.body.readReceipts),
    friendAlerts: Boolean(req.body.friendAlerts),
    allowCalls: Boolean(req.body.allowCalls),
  };
  saveDatabase();
  broadcastPresence(user.id);
  res.json({ ok: true, privacy: user.privacy });
});

// ── Users, Friends & Notifications ───────────────────────────────────────────
app.get('/api/users', requireAuth, (req, res) => {
  const query = String(req.query.q || '').toLowerCase();
  const list = Object.values(users)
    .filter((user) => user.id !== req.userId)
    .filter((user) => !query || user.name.toLowerCase().includes(query) || user.username.toLowerCase().includes(query))
    .map((user) => publicUser(user, req.userId))
    .sort((a, b) => a.name.localeCompare(b.name));
  res.json(list);
});

app.get('/api/friends', requireAuth, (req, res) => {
  const friends = Object.values(users)
    .filter((user) => user.id !== req.userId && getFriendStatus(req.userId, user.id) === 'friends')
    .map((user) => publicUser(user, req.userId));
  res.json(friends);
});

app.get('/api/notifications', requireAuth, (req, res) => {
  res.json(notifications.filter((n) => n.userId === req.userId).sort((a, b) => b.createdAt - a.createdAt));
});

app.post('/api/notifications/read', requireAuth, (req, res) => {
  notifications.filter((n) => n.userId === req.userId).forEach((n) => {
    n.read = true;
  });
  saveDatabase();
  broadcastToUser(req.userId, { type: 'notifications_read' });
  res.json({ ok: true });
});

// Public invite preview for ?add=<username> links (returns only safe public profile fields)
app.get('/api/invite/:username', (req, res) => {
  const uname = String(req.params.username || '').trim().toLowerCase().replace(/^@/, '').replace(/[^a-z0-9_]/g, '');
  const targetId = usersByUsername.get(uname);
  if (!targetId || !users[targetId]) return res.status(404).json({ error: 'Invite link not found.' });
  const u = users[targetId];
  res.json({
    name: u.name,
    username: u.username,
    avatar: u.avatar,
    color: u.color,
    photoUrl: u.photoUrl || '',
    bio: u.bio || '',
  });
});

// Connect instantly via a friend's shared invite link (?add=<username>)
app.post('/api/friends/accept-invite', requireAuth, (req, res) => {
  const uname = String(req.body.username || '').trim().toLowerCase().replace(/^@/, '').replace(/[^a-z0-9_]/g, '');
  const otherId = usersByUsername.get(uname);
  if (!otherId || !users[otherId]) return res.status(404).json({ error: 'User not found.' });
  if (otherId === req.userId) return res.status(400).json({ error: 'That is your own invite link.' });

  const key = pairKey(req.userId, otherId);
  friendships.set(key, { requesterId: otherId, addresseeId: req.userId, status: 'accepted', createdAt: Date.now() });
  const convo = ensureConversation(req.userId, otherId);
  pushNotification(otherId, { type: 'friend_accept', fromUserId: req.userId, text: `${users[req.userId].name} connected with you via your invite link.` });
  saveDatabase();
  broadcastToUser(otherId, { type: 'friend_updated', user: publicUser(users[req.userId], otherId), conversation: conversationSummary(convo, otherId) });
  res.json({ status: 'friends', user: publicUser(users[otherId], req.userId), conversation: conversationSummary(convo, req.userId) });
});

// Quick-add friend by @username, email, or 10-digit phone (auto-accepts mutual requests!)
app.post('/api/friends/add-by-identifier', requireAuth, (req, res) => {
  const raw = String(req.body.identifier || '').trim().toLowerCase();
  if (!raw) return res.status(400).json({ error: 'Enter a @username, email, or 10-digit phone number.' });

  const cleanedUsername = raw.replace(/^@/, '').replace(/[^a-z0-9_]/g, '');
  const cleanedPhone = normalizePhone(raw);
  const otherId =
    usersByUsername.get(cleanedUsername) ||
    usersByEmail.get(raw) ||
    (cleanedPhone ? usersByPhone.get(cleanedPhone) : null);

  if (!otherId || !users[otherId]) {
    return res.status(404).json({ error: 'No user found with that username, email, or phone.' });
  }
  if (otherId === req.userId) {
    return res.status(400).json({ error: 'You cannot add yourself.' });
  }

  const key = pairKey(req.userId, otherId);
  const existing = friendships.get(key);

  if (existing?.status === 'accepted') {
    const convo = ensureConversation(req.userId, otherId);
    return res.json({ status: 'friends', user: publicUser(users[otherId], req.userId), conversation: conversationSummary(convo, req.userId) });
  }

  // If they already sent us a request, accept immediately!
  if (existing?.status === 'pending' && existing.addresseeId === req.userId) {
    existing.status = 'accepted';
    const convo = ensureConversation(req.userId, otherId);
    pushNotification(otherId, { type: 'friend_accept', fromUserId: req.userId, text: `${users[req.userId].name} accepted your friend request.` });
    saveDatabase();
    broadcastToUser(otherId, { type: 'friend_updated', user: publicUser(users[req.userId], otherId), conversation: conversationSummary(convo, otherId) });
    return res.json({ status: 'friends', user: publicUser(users[otherId], req.userId), conversation: conversationSummary(convo, req.userId) });
  }

  if (existing?.status === 'pending') {
    return res.json({ status: 'requested', user: publicUser(users[otherId], req.userId) });
  }

  friendships.set(key, { requesterId: req.userId, addresseeId: otherId, status: 'pending', createdAt: Date.now() });
  pushNotification(otherId, { type: 'friend_request', fromUserId: req.userId, text: `${users[req.userId].name} sent you a friend request.` });
  broadcastToUser(otherId, { type: 'friend_request_received', user: publicUser(users[req.userId], otherId) });
  saveDatabase();
  res.json({ status: 'requested', user: publicUser(users[otherId], req.userId) });
});

app.post('/api/friends/:id/request', requireAuth, (req, res) => {
  const userId = req.userId;
  const otherId = req.params.id;
  if (!users[otherId] || otherId === userId) return res.status(404).json({ error: 'User not found.' });

  const key = pairKey(userId, otherId);
  const existing = friendships.get(key);
  if (existing?.status === 'accepted') return res.json({ status: 'friends', user: publicUser(users[otherId], userId) });
  if (existing?.status === 'pending' && existing.addresseeId === userId) {
    existing.status = 'accepted';
    const convo = ensureConversation(userId, otherId);
    pushNotification(otherId, { type: 'friend_accept', fromUserId: userId, text: `${users[userId].name} accepted your friend request.` });
    saveDatabase();
    broadcastToUser(otherId, { type: 'friend_updated', user: publicUser(users[userId], otherId), conversation: conversationSummary(convo, otherId) });
    return res.json({ status: 'friends', user: publicUser(users[otherId], userId), conversation: conversationSummary(convo, userId) });
  }
  if (existing?.status === 'pending') return res.json({ status: getFriendStatus(userId, otherId), user: publicUser(users[otherId], userId) });

  friendships.set(key, { requesterId: userId, addresseeId: otherId, status: 'pending', createdAt: Date.now() });
  pushNotification(otherId, { type: 'friend_request', fromUserId: userId, text: `${users[userId].name} sent you a friend request.` });
  broadcastToUser(otherId, { type: 'friend_request_received', user: publicUser(users[userId], otherId) });
  saveDatabase();
  res.json({ status: 'requested', user: publicUser(users[otherId], userId) });
});

app.post('/api/friends/:id/accept', requireAuth, (req, res) => {
  const userId = req.userId;
  const otherId = req.params.id;
  const link = getFriendship(userId, otherId);
  if (!link || link.status !== 'pending' || link.addresseeId !== userId) {
    return res.status(400).json({ error: 'No incoming friend request.' });
  }
  link.status = 'accepted';
  const convo = ensureConversation(userId, otherId);
  pushNotification(otherId, { type: 'friend_accept', fromUserId: userId, text: `${users[userId].name} accepted your friend request.` });
  saveDatabase();
  broadcastToUser(otherId, { type: 'friend_updated', user: publicUser(users[userId], otherId), conversation: conversationSummary(convo, otherId) });
  res.json({ status: 'friends', user: publicUser(users[otherId], userId), conversation: conversationSummary(convo, userId) });
});

app.post('/api/friends/:id/decline', requireAuth, (req, res) => {
  const userId = req.userId;
  const otherId = req.params.id;
  const link = getFriendship(userId, otherId);
  if (!link || link.status !== 'pending') {
    return res.status(400).json({ error: 'No pending friend request.' });
  }
  friendships.delete(pairKey(userId, otherId));
  saveDatabase();
  broadcastToUser(otherId, { type: 'friend_updated', user: publicUser(users[userId], otherId) });
  res.json({ status: 'none', user: publicUser(users[otherId], userId) });
});

app.delete('/api/friends/:id', requireAuth, (req, res) => {
  const otherId = req.params.id;
  if (!users[otherId]) return res.status(404).json({ error: 'User not found.' });
  friendships.delete(pairKey(req.userId, otherId));
  saveDatabase();
  broadcastToUser(otherId, { type: 'friend_updated', user: publicUser(users[req.userId], otherId) });
  res.json({ status: 'none', user: publicUser(users[otherId], req.userId) });
});

// ── Conversations, Groups & Messages ─────────────────────────────────────────
app.get('/api/conversations', requireAuth, (req, res) => {
  const myConvos = Object.values(conversations)
    .filter((c) => c.participants.includes(req.userId))
    .map((c) => conversationSummary(c, req.userId))
    .sort((a, b) => b.timestamp - a.timestamp);
  res.json(myConvos);
});

app.post('/api/conversations/:id/archive', requireAuth, (req, res) => {
  const convo = conversations[req.params.id];
  if (!convo || !convo.participants.includes(req.userId)) return res.status(404).json({ error: 'Not found.' });
  convo.archivedBy = convo.archivedBy || [];
  const idx = convo.archivedBy.indexOf(req.userId);
  if (idx >= 0) convo.archivedBy.splice(idx, 1);
  else convo.archivedBy.push(req.userId);
  saveDatabase();
  res.json({ ok: true, archived: convo.archivedBy.includes(req.userId) });
});

app.get('/api/conversations/:id/messages', requireAuth, (req, res) => {
  const convo = conversations[req.params.id];
  if (!convo || !convo.participants.includes(req.userId)) return res.status(404).json({ error: 'Not found.' });

  const allowReceipts = users[req.userId]?.privacy?.readReceipts !== false;
  if (allowReceipts) {
    convo.messages.forEach((m) => {
      if (m.senderId !== req.userId && !(m.readBy || []).includes(req.userId)) {
        m.readBy = Array.from(new Set([...(m.readBy || []), req.userId]));
        broadcastToUser(m.senderId, { type: 'message_read', conversationId: convo.id, messageId: m.id, userId: req.userId });
      }
    });
    saveDatabase();
  }
  res.json(convo.messages);
});

app.post('/api/conversations', requireAuth, (req, res) => {
  const otherId = req.body.userId;
  if (!users[otherId] || otherId === req.userId) return res.status(404).json({ error: 'User not found.' });
  if (getFriendStatus(req.userId, otherId) !== 'friends') {
    return res.status(403).json({ error: 'Add this person as a friend before chatting.' });
  }
  const convo = ensureConversation(req.userId, otherId);
  saveDatabase();
  res.json(conversationSummary(convo, req.userId));
});

app.post('/api/groups', requireAuth, (req, res) => {
  const name = cleanText(req.body.name, 48);
  const participantIds = Array.from(new Set(Array.isArray(req.body.participantIds) ? req.body.participantIds : []))
    .filter((id) => id !== req.userId && users[id] && getFriendStatus(req.userId, id) === 'friends');

  if (!name) return res.status(400).json({ error: 'Group name is required.' });
  if (!participantIds.length) return res.status(400).json({ error: 'Choose at least one friend for the group.' });

  const convo = {
    id: uuidv4(),
    type: 'group',
    name,
    ownerId: req.userId,
    participants: [req.userId, ...participantIds],
    archivedBy: [],
    messages: [],
    createdAt: Date.now(),
  };
  conversations[convo.id] = convo;
  saveDatabase();

  convo.participants
    .filter((id) => id !== req.userId)
    .forEach((userId) => {
      pushNotification(userId, { type: 'group_invite', fromUserId: req.userId, text: `${users[req.userId].name} added you to ${name}.` });
      broadcastToUser(userId, { type: 'conversation_added', conversation: conversationSummary(convo, userId) });
    });
  saveDatabase();
  res.json(conversationSummary(convo, req.userId));
});

app.post('/api/groups/:id/participants', requireAuth, (req, res) => {
  const convo = conversations[req.params.id];
  if (!convo || convo.type !== 'group' || !convo.participants.includes(req.userId)) {
    return res.status(404).json({ error: 'Group not found.' });
  }
  const ids = Array.from(new Set(Array.isArray(req.body.participantIds) ? req.body.participantIds : []))
    .filter((id) => users[id] && !convo.participants.includes(id) && getFriendStatus(req.userId, id) === 'friends');
  if (!ids.length) return res.status(400).json({ error: 'Choose friends who are not already in the group.' });

  convo.participants.push(...ids);
  saveDatabase();
  ids.forEach((userId) => {
    pushNotification(userId, { type: 'group_invite', fromUserId: req.userId, text: `${users[req.userId].name} added you to ${convo.name}.` });
    broadcastToUser(userId, { type: 'conversation_added', conversation: conversationSummary(convo, userId) });
  });
  saveDatabase();
  broadcastToConversation(convo, { type: 'conversation_updated', conversationId: convo.id });
  res.json(conversationSummary(convo, req.userId));
});

app.post('/api/conversations/:id/messages', requireAuth, (req, res) => {
  const convo = conversations[req.params.id];
  if (!convo || !convo.participants.includes(req.userId)) return res.status(404).json({ error: 'Not found.' });

  const text = cleanText(req.body.text, 2000);
  let attachment = null;
  if (req.body.attachment) {
    try {
      attachment = sanitizeAttachment(req.body.attachment);
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
  }
  if (!text && !attachment) {
    return res.status(400).json({ error: 'Message cannot be empty.' });
  }

  let safeReplyTo = null;
  if (req.body.replyTo && typeof req.body.replyTo === 'object' && req.body.replyTo.id) {
    const target = convo.messages.find((m) => m.id === req.body.replyTo.id && !m.deleted);
    if (target) {
      const targetSender = users[target.senderId];
      safeReplyTo = {
        id: target.id,
        name: targetSender ? targetSender.name : 'Someone',
        text: target.text || (target.attachment ? target.attachment.name : 'Attachment'),
      };
    }
  }

  const msg = {
    id: uuidv4(),
    senderId: req.userId,
    text,
    attachment,
    timestamp: Date.now(),
    type: attachment ? attachment.kind : 'text',
    readBy: [req.userId],
    deliveredTo: [req.userId],
    replyTo: safeReplyTo,
  };
  convo.messages.push(msg);
  saveDatabase();
  broadcastToConversation(convo, { type: 'new_message', conversationId: convo.id, message: msg });
  res.json(msg);
});

app.delete('/api/conversations/:id/messages/:msgId', requireAuth, (req, res) => {
  const convo = conversations[req.params.id];
  if (!convo || !convo.participants.includes(req.userId)) return res.status(404).json({ error: 'Not found.' });
  const msg = convo.messages.find((m) => m.id === req.params.msgId);
  if (!msg) return res.status(404).json({ error: 'Message not found.' });
  if (msg.senderId !== req.userId) return res.status(403).json({ error: 'Not authorized.' });

  msg.text = 'This message was deleted';
  msg.attachment = null;
  msg.deleted = true;
  saveDatabase();

  broadcastToConversation(convo, { type: 'message_deleted', conversationId: convo.id, messageId: msg.id, text: msg.text });
  res.json({ success: true });
});

app.post('/api/conversations/:id/messages/:msgId/react', requireAuth, (req, res) => {
  const emoji = String(req.body.emoji || '');
  if (!ALLOWED_REACTIONS.has(emoji)) {
    return res.status(400).json({ error: 'Unsupported reaction.' });
  }
  const convo = conversations[req.params.id];
  if (!convo || !convo.participants.includes(req.userId)) return res.status(404).json({ error: 'Not found.' });
  const msg = convo.messages.find((m) => m.id === req.params.msgId);
  if (!msg || msg.deleted) return res.status(404).json({ error: 'Message not found.' });

  if (!msg.reactions) msg.reactions = {};
  if (msg.reactions[req.userId] === emoji) {
    delete msg.reactions[req.userId];
  } else {
    msg.reactions[req.userId] = emoji;
  }
  saveDatabase();

  broadcastToConversation(convo, { type: 'message_reaction', conversationId: convo.id, messageId: msg.id, reactions: msg.reactions });
  res.json({ success: true, reactions: msg.reactions });
});

// ── Feed Posts & Stories ─────────────────────────────────────────────────────
app.get('/api/posts', requireAuth, (req, res) => {
  res.json(
    posts
      .filter((post) => users[post.userId])
      .map((post) => ({
        ...post,
        user: publicUser(users[post.userId], req.userId),
        liked: post.likes?.includes(req.userId) || false,
        likeCount: post.likes?.length || 0,
      }))
      .sort((a, b) => b.createdAt - a.createdAt)
  );
});

app.post('/api/posts', requireAuth, (req, res) => {
  const text = cleanText(req.body.text, 500);
  const imageUrl = sanitizeImageUrl(req.body.imageUrl);
  if (!text && !imageUrl) return res.status(400).json({ error: 'Write something or add a valid image URL.' });
  const post = { id: uuidv4(), userId: req.userId, text, imageUrl, likes: [], createdAt: Date.now() };
  posts.unshift(post);
  saveDatabase();
  res.json({ ...post, user: publicUser(users[req.userId], req.userId), liked: false, likeCount: 0 });
});

app.post('/api/posts/:id/like', requireAuth, (req, res) => {
  const post = posts.find((item) => item.id === req.params.id);
  if (!post) return res.status(404).json({ error: 'Post not found.' });
  post.likes = post.likes || [];
  if (post.likes.includes(req.userId)) post.likes = post.likes.filter((id) => id !== req.userId);
  else post.likes.push(req.userId);
  saveDatabase();
  res.json({ liked: post.likes.includes(req.userId), likeCount: post.likes.length });
});

app.get('/api/stories', requireAuth, (req, res) => {
  const dayAgo = Date.now() - 86400000;
  res.json(
    stories
      .filter((story) => story.createdAt >= dayAgo && users[story.userId])
      .map((story) => ({ ...story, user: publicUser(users[story.userId], req.userId) }))
      .sort((a, b) => b.createdAt - a.createdAt)
  );
});

app.post('/api/stories', requireAuth, (req, res) => {
  const text = cleanText(req.body.text, 180);
  const imageUrl = sanitizeImageUrl(req.body.imageUrl);
  if (!text && !imageUrl) return res.status(400).json({ error: 'Write a story or add a valid image URL.' });
  const story = { id: uuidv4(), userId: req.userId, text, imageUrl, createdAt: Date.now() };
  stories.unshift(story);
  saveDatabase();
  res.json({ ...story, user: publicUser(users[req.userId], req.userId) });
});

// ── WebSocket Server (Participant-Verified Signaling & Presence) ─────────────
wss.on('connection', (ws, req) => {
  const params = new URLSearchParams((req.url || '').split('?')[1] || '');
  const token = params.get('token');
  const userId = getSessionUserId(token);
  if (!userId) {
    ws.close(4001, 'Unauthorized');
    return;
  }

  clients.set(ws, { userId });
  users[userId].online = true;
  ws.send(JSON.stringify({ type: 'connected', userId }));
  broadcastPresence(userId);

  ws.on('message', (data) => {
    try {
      const msg = JSON.parse(String(data));
      if (!msg || typeof msg !== 'object') return;

      const convo = conversations[msg.conversationId];
      // Strict IDOR protection: verify user belongs to the target conversation
      if (!convo || !convo.participants.includes(userId)) return;

      if (msg.type === 'typing') {
        broadcastToConversation(
          convo,
          { type: 'typing', conversationId: convo.id, userId, typing: Boolean(msg.typing) },
          userId
        );
      } else if (msg.type === 'mark_delivered') {
        const m = convo.messages.find((item) => item.id === msg.messageId);
        if (m && m.senderId !== userId && !(m.deliveredTo || []).includes(userId)) {
          m.deliveredTo = Array.from(new Set([...(m.deliveredTo || []), userId]));
          saveDatabase();
          broadcastToUser(m.senderId, { type: 'message_delivered', conversationId: convo.id, messageId: m.id, userId });
        }
      } else if (msg.type === 'mark_read') {
        if (users[userId]?.privacy?.readReceipts === false) return;
        const m = convo.messages.find((item) => item.id === msg.messageId);
        if (m && m.senderId !== userId && !(m.readBy || []).includes(userId)) {
          m.readBy = Array.from(new Set([...(m.readBy || []), userId]));
          saveDatabase();
          broadcastToUser(m.senderId, { type: 'message_read', conversationId: convo.id, messageId: m.id, userId });
        }
      } else if (['call_offer', 'call_answer', 'ice_candidate', 'call_reject', 'call_end'].includes(msg.type)) {
        convo.participants.forEach((participantId) => {
          if (participantId !== userId) {
            if (msg.type === 'call_offer' && users[participantId]?.privacy?.allowCalls === false) {
              broadcastToUser(userId, { type: 'call_reject', conversationId: convo.id, reason: 'Calls disabled by user' });
              return;
            }
            broadcastToUser(participantId, {
              type: msg.type,
              conversationId: convo.id,
              senderId: userId,
              senderName: users[userId]?.name || 'Someone',
              kind: msg.kind === 'video' ? 'video' : 'voice',
              sdp: msg.sdp,
              candidate: msg.candidate,
            });
          }
        });
      }
    } catch (e) {
      console.error('WS message error:', e.message);
    }
  });

  ws.on('close', () => {
    clients.delete(ws);
    const stillConnected = [...clients.values()].some((client) => client.userId === userId);
    if (users[userId]) {
      users[userId].online = stillConnected;
      saveDatabase();
      broadcastPresence(userId);
    }
  });
});

// ── Fallback JSON Error Handler ──────────────────────────────────────────────
app.use((err, req, res, next) => {
  if (err?.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Request payload is too large (max 2 MB).' });
  }
  console.error('Server error:', err);
  res.status(500).json({ error: 'Something went wrong on the server.' });
});

const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '0.0.0.0';
server.listen(PORT, HOST, () => {
  console.log(`\nNexus Chat server running on http://${HOST}:${PORT}\n`);
  if (!IS_PRODUCTION || process.env.SEED_STARTER_ACCOUNTS === 'true') {
    console.log('Starter logins: rona@example.com / password, fabio@example.com / password, maya@example.com / password');
  }
});
