/**
 * PrintPay C2B / M-Pesa STK Push backend.
 * Provider credentials stay server-side. PostgreSQL stores payment state.
 */
import "dotenv/config";
import express from "express";
import cors from "cors";
import pg from "pg";
import rateLimit from "express-rate-limit";

const { Pool } = pg;
const app = express();
const PORT = Number(process.env.PORT || 3000);
const PRINTPAY_API_KEY = process.env.PRINTPAY_API_KEY || "";
const PRINTPAY_BASE_URL = (process.env.PRINTPAY_BASE_URL || "https://printpay.co.ke").replace(/\/+$/, "");
const PRINTPAY_CALLBACK_TOKEN = process.env.PRINTPAY_CALLBACK_TOKEN || "";
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || "").replace(/\/+$/, "");
const DATABASE_URL = process.env.DATABASE_URL || "";

if (!DATABASE_URL) {
  console.error("DATABASE_URL is required. Configure PostgreSQL before starting the server.");
  process.exit(1);
}
if (!/^https:\/\//i.test(PRINTPAY_BASE_URL)) {
  console.error("PRINTPAY_BASE_URL must be an HTTPS URL.");
  process.exit(1);
}

const pool = new Pool({
  connectionString: DATABASE_URL,
  ...(process.env.PGSSL === "true" ? { ssl: { rejectUnauthorized: false } } : {})
});

// Open CORS lets any browser frontend call this API. It is not authentication.
app.use(cors({ origin: "*", methods: ["GET", "POST", "OPTIONS"], allowedHeaders: ["Content-Type", "Accept"] }));
app.use(express.json({ limit: "32kb" }));
app.use(express.urlencoded({ extended: false, limit: "32kb" }));
app.disable("x-powered-by");

const stkLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: Number(process.env.STK_RATE_LIMIT || 10),
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { ok: false, message: "Too many payment requests. Please wait and try again." }
});
const statusLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: Number(process.env.STATUS_RATE_LIMIT || 60),
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { ok: false, message: "Too many status checks. Please wait and try again." }
});

function sendJson(res, status, data) { return res.status(status).json(data); }
function compact(value) {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined && v !== null && v !== ""));
}
function cleanStatus(value, resultCode) {
  if (resultCode !== undefined && resultCode !== null && String(resultCode) !== "") {
    if (Number(resultCode) === 0) return "completed";
    return "failed";
  }
  const s = String(value || "").trim().toLowerCase();
  if (["success", "successful", "completed", "complete", "paid"].includes(s)) return "completed";
  if (["failed", "failure", "error", "cancelled", "canceled", "rejected", "timeout", "timed_out"].includes(s)) return "failed";
  return "processing";
}
function normalizePhone(value) {
  let phone = String(value || "").replace(/[\s()+-]/g, "");
  if (phone.startsWith("+")) phone = phone.slice(1);
  if (phone.startsWith("0")) phone = `254${phone.slice(1)}`;
  if (phone.startsWith("7") || phone.startsWith("1")) phone = `254${phone}`;
  return phone;
}
function unwrapProviderPayload(payload) {
  if (payload && typeof payload === "object" && payload.data && typeof payload.data === "object") return payload.data;
  return payload || {};
}
function normalizeProviderStatus(payload, existing = {}) {
  const p = unwrapProviderPayload(payload);
  const status = cleanStatus(p.status, p.result_code);
  return compact({
    ok: status === "completed",
    status,
    checkout_request_id: String(p.checkout_id || p.checkout_request_id || existing.checkout_request_id || ""),
    payment_id: p.id || p.payment_id || existing.payment_id,
    phone: p.phone_number || p.phone || existing.phone,
    amount: p.amount ?? existing.amount,
    receipt: p.mpesa_receipt_number || p.mpesa_receipt || p.receipt || existing.receipt,
    result_code: p.result_code,
    result_desc: p.result_desc || p.message || existing.result_desc || `PrintPay status: ${p.status || "PENDING"}`,
    provider_response: p,
    updated_at: new Date().toISOString()
  });
}

async function savePayment(payment) {
  const id = String(payment.checkout_request_id || "");
  if (!id) throw new Error("Cannot save a payment without its PrintPay checkout ID.");
  // Do not let a late initiation response or stale poll downgrade a final result.
  await pool.query(
    `INSERT INTO payments (checkout_request_id, data, updated_at)
     VALUES ($1, $2::jsonb, NOW())
     ON CONFLICT (checkout_request_id) DO UPDATE SET
       data = CASE
         WHEN payments.data->>'status' IN ('completed','failed')
           AND EXCLUDED.data->>'status' = 'processing'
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
async function checkPrintPayStatus(checkoutId) {
  const url = new URL(`${PRINTPAY_BASE_URL}/api/stk_push`);
  url.searchParams.set("check_status", checkoutId);
  const response = await fetch(url, { method: "GET", headers: { Accept: "application/json" }, signal: AbortSignal.timeout(30000) });
  const raw = await response.text();
  let payload;
  try { payload = JSON.parse(raw); }
  catch { throw new Error(`PrintPay returned a non-JSON status response (HTTP ${response.status}).`); }
  if (!response.ok) throw new Error(payload.message || payload.error || `PrintPay status check failed (HTTP ${response.status}).`);
  return payload;
}
function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && left.length > 0 && (awaitlessTimingSafeEqual(left, right));
}
function awaitlessTimingSafeEqual(a, b) {
  // Constant-time comparison for equal-length token values.
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}
function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}
function receiptHtml(p) {
  const status = cleanStatus(p.status);
  const success = status === "completed";
  const failed = status === "failed";
  const color = success ? "#059669" : failed ? "#dc2626" : "#7c3aed";
  const title = success ? "Payment successful" : failed ? "Payment not completed" : "Waiting for M-Pesa";
  const icon = success ? "✓" : failed ? "!" : "…";
  const message = p.result_desc || p.message || "STK prompt sent. Enter your M-Pesa PIN on your phone to continue.";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="${status === "processing" ? "6" : "0"}"><title>${escapeHtml(title)}</title><style>*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:22px;font-family:Inter,system-ui,Arial;background:linear-gradient(135deg,#eef2ff,#fdf2f8 55%,#ecfeff);color:#172033}.card{width:min(100%,480px);background:white;border-radius:26px;overflow:hidden;box-shadow:0 24px 70px #1e293b20}.top{padding:30px 26px;color:white;background:linear-gradient(120deg,${color},#2563eb)}.icon{width:62px;height:62px;border-radius:50%;display:grid;place-items:center;background:#ffffff26;font-size:36px;font-weight:800}h1{font-size:25px;margin:18px 0 6px}.sub{opacity:.9;margin:0}.body{padding:26px}.message{padding:16px;border-radius:15px;background:#f8fafc;line-height:1.55;margin-bottom:20px}.row{display:flex;justify-content:space-between;gap:12px;padding:12px 0;border-bottom:1px solid #edf0f5;font-size:14px}.row span:first-child{color:#64748b}.row strong{text-align:right;overflow-wrap:anywhere}.amount{font-size:30px;font-weight:800;color:#111827;margin:6px 0 18px}.note{font-size:12px;color:#64748b;margin-top:20px;line-height:1.5}a{display:inline-block;margin-top:18px;color:#4f46e5;text-decoration:none;font-weight:700}</style></head><body><main class="card"><header class="top"><div class="icon">${icon}</div><h1>${escapeHtml(title)}</h1><p class="sub">${success ? "Your M-Pesa payment has been confirmed." : failed ? "Please review the provider response below." : "The prompt has been sent to your phone."}</p></header><section class="body"><div class="amount">KES ${escapeHtml(p.amount ?? "—")}</div><div class="message">${escapeHtml(message)}</div><div class="row"><span>Status</span><strong>${escapeHtml(status.toUpperCase())}</strong></div><div class="row"><span>Phone</span><strong>${escapeHtml(p.phone || "—")}</strong></div><div class="row"><span>M-Pesa receipt</span><strong>${escapeHtml(p.receipt || "Not available yet")}</strong></div><div class="row"><span>Checkout ID</span><strong>${escapeHtml(p.checkout_request_id || "—")}</strong></div><div class="row"><span>Updated</span><strong>${escapeHtml(p.updated_at || "—")}</strong></div><p class="note">${status === "processing" ? "We are checking the payment status with PrintPay. Never share your M-Pesa PIN." : "This receipt shows the latest PrintPay transaction status."}</p><a href="javascript:location.reload()">Refresh status</a></section></main></body></html>`;
}

async function initializeDatabase() {
  await pool.query(`CREATE TABLE IF NOT EXISTS payments (
    checkout_request_id TEXT PRIMARY KEY,
    data JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  await pool.query("CREATE INDEX IF NOT EXISTS payments_updated_at_idx ON payments (updated_at)");
}

app.get("/", (_req, res) => res.json({ ok: true, service: "PrintPay C2B STK backend", provider: "PrintPay", cors: "all origins", database: "postgresql" }));
app.get("/health", async (_req, res) => {
  try {
    await pool.query("SELECT 1");
    return res.json({ ok: true, database: "connected", provider: "PrintPay", api_key_configured: Boolean(PRINTPAY_API_KEY) });
  } catch {
    return sendJson(res, 503, { ok: false, database: "unavailable" });
  }
});

app.post(["/api/stk", "/stk"], stkLimiter, async (req, res) => {
  if (!PRINTPAY_API_KEY) return sendJson(res, 500, { ok: false, message: "Server configuration error: PRINTPAY_API_KEY is not set." });
  const body = req.body || {};
  const phone = normalizePhone(body.phone || body.phone_number || body.mobile || body.msisdn);
  const amount = Number(body.amount);
  if (!/^254[17]\d{8}$/.test(phone) || !Number.isInteger(amount) || amount < 1 || amount > 250000) {
    return sendJson(res, 400, { ok: false, message: "Provide a valid Kenyan mobile number and a whole amount from KES 1 to KES 250,000." });
  }

  const form = new URLSearchParams({ x_api_key: PRINTPAY_API_KEY, phone_number: phone, amount: String(amount) });
  try {
    const upstream = await fetch(`${PRINTPAY_BASE_URL}/api/stk_push`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json", "User-Agent": "PrintPay-Checkout/1.0" },
      body: form,
      signal: AbortSignal.timeout(35000)
    });
    const raw = await upstream.text();
    let result;
    try { result = JSON.parse(raw); }
    catch { result = { message: raw || `PrintPay returned HTTP ${upstream.status}` }; }
    const provider = unwrapProviderPayload(result);
    const checkoutId = String(provider.checkout_id || provider.checkout_request_id || "");
    const accepted = upstream.ok && String(provider.status || "").toLowerCase() === "success" && checkoutId;
    if (!accepted) {
      const message = provider.message || provider.error || result.message || result.error || "PrintPay did not accept the STK request.";
      return sendJson(res, upstream.status >= 400 ? upstream.status : 502, { ok: false, status: "failed", message, provider_response: result });
    }

    const payment = compact({
      ok: true,
      status: "processing",
      message: "PrintPay accepted the STK request. Ask the customer to complete the prompt on their phone.",
      checkout_request_id: checkoutId,
      phone,
      amount,
      receipt: null,
      result_desc: provider.message || "STK prompt sent. Enter your M-Pesa PIN on your phone.",
      provider_response: result,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    });
    await savePayment(payment);
    return sendJson(res, 200, {
      ...payment,
      receipt_url: `/receipt/${encodeURIComponent(checkoutId)}`,
      status_url: `/api/payment/${encodeURIComponent(checkoutId)}`
    });
  } catch (err) {
    console.error("PrintPay STK initiation error:", err.message);
    return sendJson(res, 502, {
      ok: false,
      status: "failed",
      message: err.name === "TimeoutError" ? "PrintPay request timed out. Check the transaction status before retrying." : "Unable to reach PrintPay or save the payment. Please try again later."
    });
  }
});

// PrintPay callback example: checkout_id, status, mpesa_receipt, amount, phone, result_code.
// The docs do not specify a signature scheme. An optional URL token can protect this route
// if the merchant callback settings allow a callback URL with a query string.
app.post("/webhook/printpay", async (req, res) => {
  try {
    if (PRINTPAY_CALLBACK_TOKEN && !safeEqual(req.query.token || "", PRINTPAY_CALLBACK_TOKEN)) {
      return sendJson(res, 401, { ok: false, error: "Invalid callback token." });
    }
    const data = req.body || {};
    const checkoutId = String(data.checkout_id || data.checkout_request_id || "");
    if (!checkoutId) return sendJson(res, 400, { ok: false, error: "Missing checkout_id in PrintPay callback." });

    // Treat callbacks as a trigger, not proof of payment: confirm with PrintPay status API.
    const providerStatus = await checkPrintPayStatus(checkoutId);
    const existing = await getPayment(checkoutId) || {};
    const verified = normalizeProviderStatus(providerStatus, { ...existing, checkout_request_id: checkoutId });
    if (data.amount !== undefined && existing.amount !== undefined && Number(data.amount) !== Number(existing.amount)) {
      console.warn(`PrintPay callback amount mismatch for checkout ${checkoutId}`);
    }
    await savePayment({ ...existing, ...verified, callback_received_at: new Date().toISOString() });
    return sendJson(res, 200, { ok: true, verified: true });
  } catch (err) {
    console.error("PrintPay callback verification error:", err.message);
    return sendJson(res, 503, { ok: false, error: "Could not verify callback with PrintPay. Retry the callback or use status polling." });
  }
});

// Status polling always asks PrintPay for the current authoritative status.
app.get("/api/payment/:checkoutId", statusLimiter, async (req, res) => {
  const checkoutId = String(req.params.checkoutId || "");
  try {
    const existing = await getPayment(checkoutId);
    if (!existing) return sendJson(res, 404, { ok: false, message: "Payment not found." });
    const providerStatus = await checkPrintPayStatus(checkoutId);
    const verified = normalizeProviderStatus(providerStatus, existing);
    await savePayment({ ...existing, ...verified });
    return res.json({ ...existing, ...verified });
  } catch (err) {
    console.error("PrintPay status check error:", err.message);
    const cached = await getPayment(checkoutId).catch(() => null);
    if (cached) return res.status(200).json({ ...cached, status_check_warning: "Live PrintPay status is temporarily unavailable; showing last saved status." });
    return sendJson(res, 502, { ok: false, message: "Could not check payment status with PrintPay." });
  }
});

app.get("/receipt/:checkoutId", async (req, res) => {
  try {
    const payment = await getPayment(req.params.checkoutId);
    if (!payment) return res.status(404).send("Payment not found.");
    return res.type("html").send(receiptHtml(payment));
  } catch (err) {
    console.error("Receipt lookup error:", err.message);
    return res.status(500).send("Could not retrieve receipt.");
  }
});

app.use((err, _req, res, next) => {
  console.error("Unhandled request error:", err.message);
  if (res.headersSent) return next(err);
  return sendJson(res, 400, { ok: false, message: "Invalid request body." });
});

initializeDatabase().then(() => {
  app.listen(PORT, () => {
    console.log(`PrintPay C2B backend listening on port ${PORT}`);
    if (!PRINTPAY_API_KEY) console.warn("WARNING: PRINTPAY_API_KEY is not configured.");
    if (PRINTPAY_CALLBACK_TOKEN) console.log("PrintPay callback token verification is enabled.");
    else console.warn("WARNING: callback URL token verification is disabled; live status is still verified against PrintPay when callback arrives and during polling.");
    if (PUBLIC_BASE_URL && !/^https:\/\//i.test(PUBLIC_BASE_URL)) console.warn("WARNING: PUBLIC_BASE_URL should use HTTPS.");
  });
}).catch(err => {
  console.error("Database initialization failed:", err.message);
  process.exit(1);
});

process.on("SIGTERM", async () => { await pool.end(); process.exit(0); });
process.on("SIGINT", async () => { await pool.end(); process.exit(0); });
