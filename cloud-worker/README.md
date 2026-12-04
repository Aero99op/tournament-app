# ⚡ Vortex 24/7 Cloud Auto-Verification Worker

Standalone 24/7 background worker for auto-verifying UPI tournament payments across FamPay, PhonePe, Google Pay, and Paytm.

---

## 🌟 Features

1. **NPCI Dynamic Reference Matcher (`tr` / `tn`)**:
   - Matches transactions using pre-locked unique tokens (e.g. `VTX982103`).
   - Zero-friction automated matching without typing mistakes.
2. **12-Digit Bank UTR Intelligent Regex**:
   - Accurately parses 12-digit bank reference IDs from SMS, emails, and app push notifications.
3. **Live Supabase Sync & Auto-Approval**:
   - Updates tournament registrations in real-time and records verified UTR alerts.
4. **Zero Dependencies & 100% Free**:
   - Runs natively on Node.js 18+ Web Standards (`fetch`, `http`).
   - Fits comfortably inside Render.com / Railway / Koyeb free tiers ($0/month).

---

## 🚀 Deployment on Render

1. Go to [Render.com](https://dashboard.render.com/) and click **New +** ➔ **Web Service**.
2. Connect your GitHub repository: `tournament-app`.
3. Configure:
   - **Root Directory**: `cloud-worker`
   - **Runtime**: `Node`
   - **Build Command**: `npm install`
   - **Start Command**: `npm start`
   - **Instance Type**: `Free`
4. Set Environment Variables in the Render dashboard:
   - `SUPABASE_URL`: Your Supabase project URL
   - `SUPABASE_SERVICE_ROLE_KEY`: Your Supabase service role key (preferred) or `SUPABASE_ANON_KEY`
   - `VTX_SMS_SECRET`: A strong random webhook secret
5. Click **Deploy Web Service**.

---

## 📡 API Endpoints

- `GET /health` (or `GET /`): Healthcheck endpoint for Render / UptimeRobot keep-alive.
- `POST /webhook/payment` (or `POST /`): Accepts incoming webhook alerts from SMS forwarders, MacroDroid, or bank alerts. Requires the `X-Secret-Key` header (or `Authorization: Bearer <VTX_SMS_SECRET>` or `secret` JSON field).
