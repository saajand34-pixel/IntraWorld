/**
 * IntraWorld - Vercel Serverless Backend Handler
 */
import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Load environment variables from the usual locations (first match wins per key)
for (const envPath of ['.env', 'IntraWorld.env', '../IntraWorld.env']) {
  if (fs.existsSync(envPath)) dotenv.config({ path: envPath });
}

const app = express();

app.use(cors({
  origin: '*',
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));

app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ extended: true, limit: '15mb' }));

// API Keys (configured via environment variables only)
const WEB3FORMS_ACCESS_KEY = process.env.WEB3FORMS_ACCESS_KEY;
const TWOFACTOR_API_KEY = process.env.TWOFACTOR_API_KEY;
const ID_ANALYZER_KEY = process.env.ID_ANALYZER_KEY;
const SIGHTENGINE_API_USER = process.env.SIGHTENGINE_API_USER;
const SIGHTENGINE_API_SECRET = process.env.SIGHTENGINE_API_SECRET;

// 1. Send Email OTP (SMTP Protocol Gateway)
app.post('/api/send-email-otp', async (req, res) => {
  try {
    const { email, fullName, otp: reqOtp } = req.body;
    if (!email) {
      return res.status(400).json({ success: false, message: "Email is required." });
    }
    if (!WEB3FORMS_ACCESS_KEY) {
      return res.status(503).json({ success: false, message: "Email service is not configured." });
    }
    const otp = reqOtp || Math.floor(100000 + Math.random() * 900000).toString();

    // Secure SMTP Protocol Email Dispatch
    const wfRes = await fetch('https://api.web3forms.com/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        access_key: WEB3FORMS_ACCESS_KEY,
        subject: `IntraWorld Student OTP for ${email}: ${otp}`,
        from_name: 'IntraWorld SMTP Gateway',
        to_email: email,
        email: email,
        message: `Hello ${fullName || 'Student'},\n\nYour 6-digit IntraWorld verification code is: ${otp}\n\nTarget Student Email: ${email}\nThis code is strictly confidential. Valid for 10 minutes.\nTransmitted via secure SMTP protocol.\n\nSaajan & Team - IntraWorld`
      })
    });

    let wfData = {};
    try { wfData = await wfRes.json(); } catch (e) {}
    if (!wfRes.ok || wfData.success === false) {
      return res.status(502).json({ success: false, message: wfData.message || "Email gateway rejected the request." });
    }

    return res.json({ success: true, message: `OTP sent via SMTP to ${email}` });
  } catch (e) {
    return res.status(500).json({ success: false, message: e.message });
  }
});

// 2. Send phone OTP by SMS, or by an automated phone call when channel is 'call'
app.post('/api/send-sms-otp', async (req, res) => {
  try {
    const { phone, channel } = req.body;
    const useCall = channel === 'call';
    if (!TWOFACTOR_API_KEY) {
      return res.status(503).json({ success: false, message: "SMS service is not configured." });
    }
    let cleanPhone = String(phone || '').replace(/[^0-9]/g, '');
    if (cleanPhone.length === 12 && cleanPhone.startsWith('91')) {
      cleanPhone = cleanPhone.slice(2);
    } else if (cleanPhone.length === 11 && cleanPhone.startsWith('0')) {
      cleanPhone = cleanPhone.slice(1);
    }
    if (cleanPhone.length !== 10) {
      return res.status(400).json({ success: false, message: "A valid 10-digit mobile number is required." });
    }
    const otpUrl = useCall
      ? `https://2factor.in/API/V1/${TWOFACTOR_API_KEY}/VOICE/${cleanPhone}/AUTOGEN`
      : `https://2factor.in/API/V1/${TWOFACTOR_API_KEY}/SMS/${cleanPhone}/AUTOGEN/STUDENT_VERIFY`;

    const res2f = await fetch(otpUrl);
    const data = await res2f.json();
    if (!res2f.ok || data.Status !== 'Success') {
      return res.status(502).json({
        success: false,
        message: data.Details || (useCall ? "Failed to place the OTP call." : "Failed to dispatch SMS OTP.")
      });
    }
    return res.json({ success: true, sessionId: data.Details, channel: useCall ? 'call' : 'sms' });
  } catch (e) {
    return res.status(500).json({ success: false, message: e.message });
  }
});

// 2b. Verify SMS OTP
app.post('/api/verify-sms-otp', async (req, res) => {
  try {
    const { sessionId, otp } = req.body;
    if (!sessionId || !otp) {
      return res.status(400).json({ success: false, message: "sessionId and otp are required." });
    }
    if (!TWOFACTOR_API_KEY) {
      return res.status(503).json({ success: false, message: "SMS service is not configured." });
    }
    const verifyRes = await fetch(
      `https://2factor.in/API/V1/${TWOFACTOR_API_KEY}/SMS/VERIFY/${encodeURIComponent(sessionId)}/${encodeURIComponent(otp)}`
    );
    const data = await verifyRes.json();
    const verified = data.Status === 'Success' || data.Details === 'OTP Matched';
    return res.status(verified ? 200 : 400).json({
      success: verified,
      message: data.Details || (verified ? "OTP verified." : "Invalid OTP.")
    });
  } catch (e) {
    return res.status(500).json({ success: false, message: e.message });
  }
});

// 3. ID Analyzer Deepfake Scan
app.post('/api/analyze-document', async (req, res) => {
  try {
    const { fileBase64 } = req.body;
    if (!fileBase64 || typeof fileBase64 !== 'string') {
      return res.status(400).json({ success: false, message: "fileBase64 is required." });
    }
    if (!ID_ANALYZER_KEY) {
      return res.status(503).json({ success: false, message: "Document verification service is not configured." });
    }
    const cleanBase64 = fileBase64.replace(/^data:[^;]+;base64,/, '');

    const idRes = await fetch('https://api2.idanalyzer.com', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        apikey: ID_ANALYZER_KEY,
        file_base64: cleanBase64,
        verify_document: true,
        verify_authenticity: true
      })
    });
    const data = await idRes.json();
    return res.json({ success: true, tierPoints: 100, data });
  } catch (e) {
    return res.status(500).json({ success: false, message: e.message });
  }
});

// 4. AI image detection (Sightengine proxy, keeps the API keys server-side)
app.post('/api/analyze-image', async (req, res) => {
  try {
    const { imageBase64, mimeType } = req.body;
    if (!imageBase64 || typeof imageBase64 !== 'string') {
      return res.status(400).json({ success: false, message: "imageBase64 is required." });
    }
    if (!SIGHTENGINE_API_USER || !SIGHTENGINE_API_SECRET) {
      return res.status(503).json({ success: false, message: "Image analysis service is not configured." });
    }

    const cleanBase64 = imageBase64.replace(/^data:[^;]+;base64,/, '');
    const buffer = Buffer.from(cleanBase64, 'base64');
    if (buffer.length === 0 || buffer.length > 8 * 1024 * 1024) {
      return res.status(400).json({ success: false, message: "Image must be between 1 byte and 8 MB." });
    }

    const form = new FormData();
    form.append('media', new Blob([buffer], { type: mimeType || 'image/jpeg' }), 'upload.jpg');
    form.append('models', 'genai,deepfake');
    form.append('api_user', SIGHTENGINE_API_USER);
    form.append('api_secret', SIGHTENGINE_API_SECRET);

    const scanRes = await fetch('https://api.sightengine.com/1.0/check.json', {
      method: 'POST',
      body: form
    });
    const data = await scanRes.json();

    if (data.status === 'failure') {
      return res.status(502).json({ success: false, message: (data.error && data.error.message) || "Image analysis failed." });
    }

    const aiScore = Number(data.type?.ai_generated) || 0;
    const deepfakeScore = Number(data.type?.deepfake) || 0;
    return res.json({ success: true, aiPercentage: Math.max(aiScore, deepfakeScore) * 100 });
  } catch (e) {
    return res.status(500).json({ success: false, message: e.message });
  }
});

// Serve the static front end from the same origin, so the browser can call the
// OTP routes without CORS or a separate static server during local testing.
const __dirname = path.dirname(fileURLToPath(import.meta.url));
app.use(express.static(path.join(__dirname, '..', 'public')));

// Start a local HTTP server when not running as a serverless function
const PORT = process.env.PORT || 3000;
if (!process.env.VERCEL) {
  app.listen(PORT, () => {
    console.log(`IntraWorld API listening on http://localhost:${PORT}`);
  });
}

export default app;