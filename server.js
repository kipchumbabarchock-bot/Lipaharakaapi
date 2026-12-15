/**
 * Lipa Haraka STK-only backend.
 * API key and callback signing secret must stay in environment variables.
 */
import "dotenv/config";
import express from "express";
import cors from "cors";
import crypto from "node:crypto";

const app = express();

// Only the named checkout frontend may call the browser-facing payment API.
const FRONTEND_ORIGIN = "https://lipaharakaapitest-production.up.railway.app";
app.use(cors({ origin: FRONTEND_ORIGIN }));

// CORS is a browser control, so also reject API requests with a missing or
// different Origin header. The provider webhook is intentionally not covered.
app.use(["/api/stk", "/api/payment"], (req, res, next) => {
  if (req.get("Origin") !== FRONTEND_ORIGIN) {
    return res.status(403).json({
      ok: false,
      message: "This payment API only accepts requests from the authorized checkout frontend."
    });
  }
  next();
});
app.use(express.json({
  limit: "32kb",
  verify: (req, res, buf) => { req.rawBody = Buffer.from(buf); }
}));
app.use(express.urlencoded({ extended: false, limit: "32kb" }));

const PORT = Number(process.env.PORT || 3000);
const API_KEY = process.env.LIPA_HARAKA_API_KEY || "";
const CALLBACK_SECRET = process.env.LIPA_HARAKA_CALLBACK_SECRET || "";
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || "https://swiftserver-production.up.railway.app").replace(/\/+$/, "");
const CHANNEL_ID = String(process.env.LIPA_HARAKA_CHANNEL_ID || "16");
const LIPA_URL = "https://lipaharakaapis.co.ke/api.php?action=api_stk";

// Lightweight in-memory status cache. Use a database for persistence in production.
const payments = new Map();

function sendJson(res, status, data) {
  return res.status(status).json(data);
}
function cleanStatus(value) {
  const s = String(value || "").toLowerCase();
  if (["completed", "success", "successful"].includes(s)) return "completed";
  if (["failed", "failure", "error"].includes(s)) return "failed";
  if (["cancelled", "canceled"].includes(s)) return "cancelled";
  if (["processing", "pending", "initiated"].includes(s)) return "processing";
  return "processing";
}
function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[c]);
}
function receiptHtml(p) {
  const status = cleanStatus(p.status);
  const success = status === "completed";
  const failed = status === "failed" || status === "cancelled";
  const color = success ? "#059669" : failed ? "#dc2626" : "#7c3aed";
  const title = success ? "Payment successful" : failed ? "Payment not completed" : "Waiting for M-Pesa";
  const icon = success ? "✓" : failed ? "!" : "…";
  const message = p.result_desc || p.message ||
    (success ? "The service request is processed successfully." :
     failed ? "The payment was not completed." :
     "STK prompt sent. Enter your M-Pesa PIN on your phone to continue.");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="${status === "processing" ? "5" : "0"}">
<title>${escapeHtml(title)}</title><style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:22px;
font-family:Inter,system-ui,Arial;background:linear-gradient(135deg,#eef2ff,#fdf2f8 55%,#ecfeff);color:#172033}
.card{width:min(100%,480px);background:white;border-radius:26px;overflow:hidden;box-shadow:0 24px 70px #1e293b20}
.top{padding:30px 26px;color:white;background:linear-gradient(120deg,${color},#2563eb)}
.icon{width:62px;height:62px;border-radius:50%;display:grid;place-items:center;background:#ffffff26;font-size:36px;font-weight:800}
h1{font-size:25px;margin:18px 0 6px}.sub{opacity:.9;margin:0}.body{padding:26px}
.message{padding:16px;border-radius:15px;background:#f8fafc;line-height:1.55;margin-bottom:20px}
.row{display:flex;justify-content:space-between;gap:12px;padding:12px 0;border-bottom:1px solid #edf0f5;font-size:14px}
.row span:first-child{color:#64748b}.row strong{text-align:right;overflow-wrap:anywhere}
.amount{font-size:30px;font-weight:800;color:#111827;margin:6px 0 18px}
.note{font-size:12px;color:#64748b;margin-top:20px;line-height:1.5}
a{display:inline-block;margin-top:18px;color:#4f46e5;text-decoration:none;font-weight:700}
</style></head><body><main class="card"><header class="top"><div class="icon">${icon}</div>
<h1>${escapeHtml(title)}</h1><p class="sub">${success ? "Your M-Pesa payment has been confirmed." : failed ? "Please review the provider response below." : "The prompt has been sent to your phone."}</p></header>
<section class="body"><div class="amount">KES ${escapeHtml(p.amount ?? "—")}</div>
<div class="message">${escapeHtml(message)}</div>
<div class="row"><span>Status</span><strong>${escapeHtml(status.toUpperCase())}</strong></div>
<div class="row"><span>Phone</span><strong>${escapeHtml(p.phone || "—")}</strong></div>
<div class="row"><span>M-Pesa receipt</span><strong>${escapeHtml(p.receipt || "Not available yet")}</strong></div>
<div class="row"><span>Checkout ID</span><strong>${escapeHtml(p.checkout_request_id || "—")}</strong></div>
<div class="row"><span>Updated</span><strong>${escapeHtml(p.timestamp || p.updated_at || "—")}</strong></div>
${status === "processing" ? '<p class="note">Keep this page open. We are waiting for Lipa Haraka’s final callback. You have time to enter your PIN on your phone; do not share your PIN with this website.</p>' : '<p class="note">This receipt displays the result and message received from Lipa Haraka.</p>'}
<a href="javascript:location.reload()">Refresh status</a></section></main></body></html>`;
}

// Health check
app.get("/", (req, res) => res.json({ ok: true, service: "Lipa Haraka STK backend" }));

// Initiate STK. Accepts JSON or form-urlencoded requests from any frontend.
app.post(["/api/stk", "/stk"], async (req, res) => {
  if (!API_KEY) return sendJson(res, 500, { ok: false, message: "Server configuration error: LIPA_HARAKA_API_KEY is not set." });

  const body = req.body || {};
  const phone = String(body.phone || body.mobile || body.msisdn || "").trim();
  const amount = Number(body.amount);
  if (!phone || !Number.isInteger(amount) || amount < 1) {
    return sendJson(res, 400, { ok: false, message: "Provide a valid phone number and an amount of at least KES 1." });
  }

  const callbackUrl = PUBLIC_BASE_URL ? `${PUBLIC_BASE_URL}/webhook/lipaharaka` : "";
  if (callbackUrl && !callbackUrl.startsWith("https://")) {
    return sendJson(res, 500, { ok: false, message: "PUBLIC_BASE_URL must use HTTPS so Lipa Haraka can reach the callback." });
  }

  const form = new URLSearchParams({
    api_key: API_KEY,
    phone,
    amount: String(amount),
    channel_id: String(body.channel_id || CHANNEL_ID)
  });
  if (callbackUrl) {
    form.set("callback_url", callbackUrl);
    if (CALLBACK_SECRET) form.set("callback_secret", CALLBACK_SECRET);
  }

  try {
    const upstream = await fetch(LIPA_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": "LipaHaraka-STK-Node/1.0"
      },
      body: form,
      signal: AbortSignal.timeout(35000)
    });
    const raw = await upstream.text();
    let result;
    try { result = JSON.parse(raw); }
    catch { result = { ok: false, message: raw || `Lipa Haraka returned HTTP ${upstream.status}` }; }

    if (!upstream.ok || !result || !result.ok) {
      const providerMessage = result?.message || result?.provider?.ResponseDescription || raw;
      return sendJson(res, upstream.status >= 400 ? upstream.status : 502, {
        ok: false, status: "failed", message: providerMessage,
        provider_response: result
      });
    }

    const provider = result.provider || {};
    const checkoutId = provider.CheckoutRequestID || result.checkout_request_id || "";
    const payment = {
      ok: true, status: "processing", message: result.message || provider.CustomerMessage ||
        provider.ResponseDescription || "STK Push initiated",
      payment_id: result.payment_id ?? null,
      checkout_request_id: checkoutId,
      phone, amount,
      receipt: null,
      result_desc: provider.CustomerMessage || provider.ResponseDescription || result.message || "STK prompt sent. Enter your M-Pesa PIN.",
      provider: result.provider || {},
      timestamp: new Date().toISOString(),
      updated_at: new Date().toISOString()
    };
    if (checkoutId) payments.set(checkoutId, payment);
    return sendJson(res, 200, {
      ...payment,
      receipt_url: checkoutId ? `/receipt/${encodeURIComponent(checkoutId)}` : null,
      status_url: checkoutId ? `/api/payment/${encodeURIComponent(checkoutId)}` : null
    });
  } catch (err) {
    return sendJson(res, 502, {
      ok: false, status: "failed",
      message: err.name === "TimeoutError" ? "Request to Lipa Haraka timed out. Please check the provider before retrying." : err.message
    });
  }
});

// Lipa Haraka final STK callback. Verifies the raw-body HMAC signature when configured.
app.post("/webhook/lipaharaka", (req, res) => {
  const raw = req.rawBody || Buffer.from(JSON.stringify(req.body || {}));
  if (CALLBACK_SECRET) {
    const expected = crypto.createHmac("sha256", CALLBACK_SECRET).update(raw).digest("hex");
    const received = String(req.get("X-Signature") || "");
    const a = Buffer.from(expected, "hex");
    const b = Buffer.from(received, "hex");
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return sendJson(res, 401, { ok: false, error: "Invalid signature" });
    }
  }

  let data;
  try { data = JSON.parse(raw.toString("utf8")); }
  catch { return sendJson(res, 400, { ok: false, error: "Invalid JSON callback" }); }

  if (data.event !== "payment.updated" || !data.checkout_request_id) {
    return sendJson(res, 400, { ok: false, error: "Invalid payment callback payload" });
  }

  const previous = payments.get(String(data.checkout_request_id)) || {};
  const status = cleanStatus(data.status);
  const updated = {
    ...previous,
    ok: status === "completed",
    status,
    payment_id: data.payment_id ?? previous.payment_id ?? null,
    checkout_request_id: String(data.checkout_request_id),
    amount: data.amount ?? previous.amount ?? null,
    phone: data.phone ?? previous.phone ?? null,
    receipt: data.receipt ?? null,
    result_desc: data.result_desc || data.message || "",
    timestamp: data.timestamp || new Date().toISOString(),
    updated_at: new Date().toISOString(),
    event: data.event
  };
  payments.set(updated.checkout_request_id, updated);
  return sendJson(res, 200, { ok: true });
});

// Frontend polls this endpoint until status is no longer processing.
app.get("/api/payment/:checkoutId", (req, res) => {
  const payment = payments.get(req.params.checkoutId);
  if (!payment) return sendJson(res, 404, { ok: false, message: "Payment not found on this server instance." });
  return res.json(payment);
});

// Colourful printable receipt/status page; auto-refreshes while processing.
app.get("/receipt/:checkoutId", (req, res) => {
  const payment = payments.get(req.params.checkoutId);
  if (!payment) return res.status(404).send("Payment not found on this server instance.");
  res.type("html").send(receiptHtml(payment));
});

app.listen(PORT, () => {
  console.log(`Lipa Haraka STK backend listening on port ${PORT}`);
  if (!API_KEY) console.warn("Set LIPA_HARAKA_API_KEY in your hosting environment.");
});
