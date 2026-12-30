# Nexus Chat v2 — Secure Realtime Webchat

Upgraded Express + WebSocket chat application with hardened authentication, dual Light/Dark emerald UI, shared files panel, and bug fixes.

## Run Locally

```bash
npm install
npm start
```

Open `http://localhost:3000`.

### Starter Accounts (Dev Mode)
- `rona@example.com` / `password`
- `fabio@example.com` / `password`
- `maya@example.com` / `password`

## Security Enhancements
- **Brute-Force Protection**: Sliding-window rate limiting on login, signup, OTP reset, and API routes (`429` + `Retry-After` lockout timer).
- **Timing-Safe Auth**: PBKDF2-SHA512 password verification using `crypto.timingSafeEqual()`, 256-bit cryptographic session tokens with 7-day expiry, and session revocation on password reset.
- **Working Forgot Password (OTP)**: 3-step email/phone OTP verification flow with single-use hashed tokens.
- **XSS & Injection Defense**: Strict CSP and security headers, prototype-pollution stripping, HTML escaping across all UI elements (including toasts & reactions), and zero inline `onclick` handlers.
- **IDOR Prevention**: Participant membership verification on every HTTP and WebSocket event (`typing`, `mark_read`, `mark_delivered`, WebRTC signaling).
- **Safe File Uploads**: Strict MIME allowlist, 1.5 MB size cap, and blocking of executable/double extensions (e.g., `selfie.jpg.php`, `.svg`, `.html`, `.js`).

## Environment Variables
See `.env.example`:
- `NODE_ENV=production`
- `HOST=0.0.0.0`
- `PORT=3000`
- `DATA_DIR=/app/data`
- `SEED_STARTER_ACCOUNTS=false`
- `GOOGLE_CLIENT_ID=` (optional; Google Sign-In auto-enables only when configured)
