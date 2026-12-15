/**
 * Lipa Haraka STK backend
 * - CORS is open to all origins (no browser Origin allow-list).
 * - Secrets remain server-side in environment variables.
 * - PostgreSQL stores payment state across restarts and server instances.
 */
import "dotenv/config";
import express from "express";
import cors from "cors";
import crypto from "node:crypto";
import pg from "pg";
import rateLimit from "express-rate-limit";

const { Pool } = pg;
const app = express();
const PORT = Number(process.env.PORT || 3000);
const API_KEY = process.env.LIPA_HARAKA_API_KEY || "";
const CALLBACK_SECRET = process.env.LIPA_HARAKA_CALLBACK_SECRET || "";
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || "").replace(/\/+$/, "");
const CHANNEL_ID = String(process.env.LIPA_HARAKA_CHANNEL_ID || "16");
const LIPA_URL = "https://lipaharakaapis.co.ke/api.php?action=api_stk";
const DATABASE_URL = process.env.DATABASE_URL || "";

if (!DATABASE_URL) {
  console.error("DATABASE_URL is required. Configure a Railway PostgreSQL database before starting this server.");
  process.exit(1);
}

const pool = new Pool({
  connectionString: DATABASE_URL,
  ...(process.env.PGSSL === "true" ? { ssl: { rejectUnauthorized: false } } : {})
});

// Public API: reflect any requesting origin; credentials are deliberately disabled.
app.use(cors({ origin: "*", methods: ["GET", "POST", "OPTIONS"], allowedHeaders: ["Content-Type", "Accept", "X-Signature"] }));
app.use(express.json({
  limit: "32kb",
  verify: (req, res, buf) => { req.rawBody = Buffer.from(buf); }
}));
app.use(express.urlencoded({ extended: false, limit: "32kb" }));
app.disable("x-powered-by");

const stkLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: Number(process.env.STK_RATE_LIMIT || 10),
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { ok: false, message: "Too many payment requests. Please wait and try again." }
});

const terminalStatuses = new Set(["completed", "failed", "cancelled"]);
function sendJson(res, status, data) { return res.status(status).json(data); }
function cleanStatus(value) {
  const s = String(value || "").toLowerCase();
  if (["completed", "success", "successful"].includes(s)) return "completed";
  if (["failed", "failure", "error"].includes(s)) return "failed";
  if (["cancelled", "canceled"].includes(s)) return "cancelled";
  return "processing";
}
function compact(value) {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined && v !== null && v !== ""));
}
async function savePayment(payment) {
  const id = String(payment.checkout_request_id || "");
  if (!id) return;
  // A callback can arrive before the STK request finishes. The upsert preserves
  // an already-final callback status when the initial processing response lands.
  await pool.query(
    `INSERT INTO payments (checkout_request_id, data, updated_at)
     VALUES ($1, $2::jsonb, NOW())
     ON CONFLICT (checkout_request_id) DO UPDATE SET
       data = CASE
         WHEN payments.data->>'status' IN ('completed','failed','cancelled')
           THEN EXCLUDED.data || payments.data
         ELSE payments.data || EXCLUDED.data
       END,
       updated_at = NOW()`,
    [id, JSON.stringify(compact(payment))]
  );
}
async function getPayment(id) {
  const result = await pool.query("SELECT data FROM payments WHERE checkout_request_id = $1", [String(id)]);
  return result.rows[0]?.data || null;
}
function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}
function receiptHtml(p) {
  const status = cleanStatus(p.status);
  const success = status === "completed";
  const failed = status === "failed" || status === "cancelled";
  const color = success ? "#059669" : failed ? "#dc2626" : "#7c3aed";
  const title = success ? "Payment successful" : failed ? "Payment not completed" : "Waiting for M-Pesa";
  const icon = success ? "✓" : failed ? "!" : "…";
  const message = p.result_desc || p.message || "STK prompt sent. Enter your M-Pesa PIN on your phone to continue.";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="${status === "processing" ? "5" : "0"}"><title>${escapeHtml(title)}</title><style>*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:22px;font-family:Inter,system-ui,Arial;background:linear-gradient(135deg,#eef2ff,#fdf2f8 55%,#ecfeff);color:#172033}.card{width:min(100%,480px);background:white;border-radius:26px;overflow:hidden;box-shadow:0 24px 70px #1e293b20}.top{padding:30px 26px;color:white;background:linear-gradient(120deg,${color},#2563eb)}.icon{width:62px;height:62px;border-radius:50%;display:grid;place-items:center;background:#ffffff26;font-size:36px;font-weight:800}h1{font-size:25px;margin:18px 0 6px}.sub{opacity:.9;margin:0}.body{padding:26px}.message{padding:16px;border-radius:15px;background:#f8fafc;line-height:1.55;margin-bottom:20px}.row{display:flex;justify-content:space-between;gap:12px;padding:12px 0;border-bottom:1px solid #edf0f5;font-size:14px}.row span:first-child{color:#64748b}.row strong{text-align:right;overflow-wrap:anywhere}.amount{font-size:30px;font-weight:800;color:#111827;margin:6px 0 18px}.note{font-size:12px;color:#64748b;margin-top:20px;line-height:1.5}a{display:inline-block;margin-top:18px;color:#4f46e5;text-decoration:none;font-weight:700}</style></head><body><main class="card"><header class="top"><div class="icon">${icon}</div><h1>${escapeHtml(title)}</h1><p class="sub">${success ? "Your M-Pesa payment has been confirmed." : failed ? "Please review the provider response below." : "The prompt has been sent to your phone."}</p></header><section class="body"><div class="amount">KES ${escapeHtml(p.amount ?? "—")}</div><div class="message">${escapeHtml(message)}</div><div class="row"><span>Status</span><strong>${escapeHtml(status.toUpperCase())}</strong></div><div class="row"><span>Phone</span><strong>${escapeHtml(p.phone || "—")}</strong></div><div class="row"><span>M-Pesa receipt</span><strong>${escapeHtml(p.receipt || "Not available yet")}</strong></div><div class="row"><span>Checkout ID</span><strong>${escapeHtml(p.checkout_request_id || "—")}</strong></div><div class="row"><span>Updated</span><strong>${escapeHtml(p.timestamp || p.updated_at || "—")}</strong></div><p class="note">${status === "processing" ? "Keep this page open while we wait for Lipa Haraka’s final callback. Never share your M-Pesa PIN." : "This receipt displays the result received from Lipa Haraka."}</p><a href="javascript:location.reload()">Refresh status</a></section></main></body></html>`;
}

async function initializeDatabase() {
  await pool.query(`CREATE TABLE IF NOT EXISTS payments (
    checkout_request_id TEXT PRIMARY KEY,
    data JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  await pool.query("CREATE INDEX IF NOT EXISTS payments_updated_at_idx ON payments (updated_at)");
}

app.get("/", (req, res) => res.json({ ok: true, service: "Lipa Haraka STK backend", cors: "all origins", database: "postgresql" }));
app.get("/health", async (req, res) => {
  try { await pool.query("SELECT 1"); return res.json({ ok: true, database: "connected" }); }
  catch { return sendJson(res, 503, { ok: false, database: "unavailable" }); }
});

app.post(["/api/stk", "/stk"], stkLimiter, async (req, res) => {
  if (!API_KEY) return sendJson(res, 500, { ok: false, message: "Server configuration error: LIPA_HARAKA_API_KEY is not set." });
  if (!PUBLIC_BASE_URL.startsWith("https://")) return sendJson(res, 500, { ok: false, message: "Set PUBLIC_BASE_URL to this backend's public HTTPS URL." });

  const body = req.body || {};
  let phone = String(body.phone || body.mobile || body.msisdn || "").replace(/[\s()+-]/g, "");
  if (phone.startsWith("0")) phone = `254${phone.slice(1)}`;
  if (phone.startsWith("7") || phone.startsWith("1")) phone = `254${phone}`;
  const amount = Number(body.amount);
  if (!/^254[17]\d{8}$/.test(phone) || !Number.isInteger(amount) || amount < 1 || amount > 250000) {
    return sendJson(res, 400, { ok: false, message: "Provide a valid Kenyan mobile number and a whole amount from KES 1 to KES 250,000." });
  }

  const callbackUrl = `${PUBLIC_BASE_URL}/webhook/lipaharaka`;
  const form = new URLSearchParams({ api_key: API_KEY, phone, amount: String(amount), channel_id: CHANNEL_ID, callback_url: callbackUrl });
  if (CALLBACK_SECRET) form.set("callback_secret", CALLBACK_SECRET);

  try {
    const upstream = await fetch(LIPA_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": "LipaHaraka-STK-Node/2.0" },
      body: form,
      signal: AbortSignal.timeout(35000)
    });
    const raw = await upstream.text();
    let result;
    try { result = JSON.parse(raw); }
    catch { result = { ok: false, message: raw || `Lipa Haraka returned HTTP ${upstream.status}` }; }

    if (!upstream.ok || !result || result.ok !== true) {
      const providerMessage = result?.message || result?.provider?.ResponseDescription || raw || "Payment provider rejected the request.";
      return sendJson(res, upstream.status >= 400 ? upstream.status : 502, { ok: false, status: "failed", message: providerMessage, provider_response: result });
    }

    const provider = result.provider || {};
    const checkoutId = provider.CheckoutRequestID || result.checkout_request_id || "";
    const payment = compact({
      ok: true, status: "processing",
      message: result.message || provider.CustomerMessage || provider.ResponseDescription || "STK Push initiated",
      payment_id: result.payment_id,
      checkout_request_id: checkoutId,
      phone, amount,
      result_desc: provider.CustomerMessage || provider.ResponseDescription || result.message || "STK prompt sent. Enter your M-Pesa PIN.",
      provider: result.provider,
      timestamp: new Date().toISOString(), updated_at: new Date().toISOString()
    });
    if (checkoutId) await savePayment(payment);
    return sendJson(res, 200, {
      ...payment,
      receipt_url: checkoutId ? `/receipt/${encodeURIComponent(checkoutId)}` : null,
      status_url: checkoutId ? `/api/payment/${encodeURIComponent(checkoutId)}` : null
    });
  } catch (err) {
    console.error("STK initiation error:", err.message);
    return sendJson(res, 502, { ok: false, status: "failed", message: err.name === "TimeoutError" ? "Request to Lipa Haraka timed out. Check the provider before retrying." : "Unable to reach the payment provider or save the payment. Please try again later." });
  }
});

app.post("/webhook/lipaharaka", async (req, res) => {
  try {
    const raw = req.rawBody || Buffer.from(JSON.stringify(req.body || {}));
    if (CALLBACK_SECRET) {
      const received = String(req.get("X-Signature") || "").trim().toLowerCase();
      const expected = crypto.createHmac("sha256", CALLBACK_SECRET).update(raw).digest("hex");
      if (!/^[a-f0-9]{64}$/.test(received)) return sendJson(res, 401, { ok: false, error: "Invalid signature" });
      const a = Buffer.from(expected, "hex");
      const b = Buffer.from(received, "hex");
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return sendJson(res, 401, { ok: false, error: "Invalid signature" });
    }

    let data;
    try { data = JSON.parse(raw.toString("utf8")); }
    catch { return sendJson(res, 400, { ok: false, error: "Invalid JSON callback" }); }
    if (data.event !== "payment.updated" || !data.checkout_request_id) {
      return sendJson(res, 400, { ok: false, error: "Invalid payment callback payload" });
    }

    const status = cleanStatus(data.status);
    const payment = compact({
      ok: status === "completed", status,
      payment_id: data.payment_id,
      checkout_request_id: String(data.checkout_request_id),
      amount: data.amount,
      phone: data.phone,
      receipt: data.receipt,
      result_desc: data.result_desc || data.message,
      timestamp: data.timestamp || new Date().toISOString(),
      updated_at: new Date().toISOString(), event: data.event
    });
    await savePayment(payment);
    return sendJson(res, 200, { ok: true });
  } catch (err) {
    console.error("Callback processing error:", err.message);
    return sendJson(res, 500, { ok: false, error: "Could not persist payment callback." });
  }
});

app.get("/api/payment/:checkoutId", async (req, res) => {
  try {
    const payment = await getPayment(req.params.checkoutId);
    if (!payment) return sendJson(res, 404, { ok: false, message: "Payment not found." });
    return res.json(payment);
  } catch (err) { console.error("Payment lookup error:", err.message); return sendJson(res, 500, { ok: false, message: "Could not retrieve payment status." }); }
});

app.get("/receipt/:checkoutId", async (req, res) => {
  try {
    const payment = await getPayment(req.params.checkoutId);
    if (!payment) return res.status(404).send("Payment not found.");
    return res.type("html").send(receiptHtml(payment));
  } catch (err) { console.error("Receipt lookup error:", err.message); return res.status(500).send("Could not retrieve receipt."); }
});

app.use((err, req, res, next) => {
  console.error("Unhandled request error:", err.message);
  if (res.headersSent) return next(err);
  return sendJson(res, 400, { ok: false, message: "Invalid request body." });
});

initializeDatabase().then(() => {
  app.listen(PORT, () => {
    console.log(`Lipa Haraka backend listening on port ${PORT}`);
    if (!API_KEY) console.warn("WARNING: LIPA_HARAKA_API_KEY is not configured.");
    if (!CALLBACK_SECRET) console.warn("WARNING: callback signature verification is disabled because LIPA_HARAKA_CALLBACK_SECRET is not configured.");
  });
}).catch(err => {
  console.error("Database initialization failed:", err.message);
  process.exit(1);
});

process.on("SIGTERM", async () => { await pool.end(); process.exit(0); });
process.on("SIGINT", async () => { await pool.end(); process.exit(0); });
