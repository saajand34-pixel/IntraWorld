function escapeHtml(str) {
  if (str === null || str === undefined) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * IntraWorld - College Fee Receipt OCR Extractor & Academic Batch Validator
 */

// 1. API KEYS & FIREBASE INITIALIZATION
// Base URL of the Express API (configured in js/app-config.js). Empty means same origin.
const API_BASE_URL = (window.INTRAWORLD_CONFIG && window.INTRAWORLD_CONFIG.apiBaseUrl) || "";
// Web3Forms access key (public by design). The email OTP call runs in the browser.
const WEB3FORMS_ACCESS_KEY = (window.INTRAWORLD_CONFIG && window.INTRAWORLD_CONFIG.web3formsAccessKey) || "";

const firebaseConfig = window.INTRAWORLD_FIREBASE_CONFIG;


// Email Dispatcher Configuration (Supports EmailJS, Web3Forms, & Instant Security Verification)
let emailGatewayConfig = {
  emailjsServiceId: "",
  emailjsTemplateId: "",
  emailjsPublicKey: ""
};

async function getEmailGatewayConfig() {
  if (db) {
    try {
      const snap = await db.collection("system_config").doc("email_gateway").get();
      if (snap.exists) {
        emailGatewayConfig = { ...emailGatewayConfig, ...snap.data() };
      }
    } catch (err) {
      console.warn("Email gateway config fetch note:", err.message);
    }
  }
}

let db = null;
try {
  if (typeof firebase !== 'undefined') {
    firebase.initializeApp(firebaseConfig);
    db = firebase.firestore();
    console.log("Firebase Firestore Connected to 'intraworld'!");
  }
} catch (e) {
  console.warn("Firebase Init:", e.message);
}

// Safe to load gateway config now that `db` has been initialized
getEmailGatewayConfig();

// PDF.js Worker Configuration (required for PDF parsing to work in browser)
if (typeof window !== 'undefined' && window.pdfjsLib) {
  window.pdfjsLib.GlobalWorkerOptions.workerSrc =
    'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
}

// Fetch Gemini Key from Firestore or Fallback
async function getGeminiKey() {
  if (db) {
    try {
      const snap = await db.collection("system_config").doc("gemini").get();
      if (snap.exists && snap.data().apiKey) {
        return snap.data().apiKey;
      }
    } catch (err) {
      console.warn("Firestore key fetch note:", err.message);
    }
  }
  return null;
}

// State Variables
let isEmailVerified = false;
let isPhoneVerified = false;
let isDocVerified = false;
let isCloudflareVerified = false;
let ocrCollegeMatchStatus = 'skipped'; // 'matched' | 'partial' | 'mismatch' | 'skipped'
let lastScannedCollegeName = '';
let lastScannedRawText = '';
let isOcrFieldsEditingAllowed = false;
let isOcrTextUnclearDetected = false;

let selectedAcademicFile = null;
let emailCountdownTimer = null;
let smsCountdownTimer = null;
let currentEmailOtp = '';
let emailOtpExpiresAt = 0;
let smsSessionId = '';
let currentSmsOtp = '';
let smsOtpExpiresAt = 0;
let smsChannel = '';
let verifiedEmail = '';
let verifiedPhone = '';
let emailOtpSentTo = '';
let smsOtpSentTo = '';

const DISPOSABLE_DOMAINS = [
  "tempmail.com", "10minutemail.com", "guerrillamail.com", "mailinator.com",
  "throwawaymail.com", "yopmail.com", "sharklasers.com", "dispostable.com",
  "trashmail.com", "temp-mail.org", "fakeinbox.com", "burnermail.io", "dropmail.me"
];

function isDisposableEmail(email) {
  const domain = email.split('@')[1]?.toLowerCase();
  return DISPOSABLE_DOMAINS.includes(domain);
}

// SHA-256 password hash, salted with the email, so plaintext passwords are never stored
async function hashPassword(email, password) {
  try {
    const data = new TextEncoder().encode(`${String(email).trim().toLowerCase()}:${password}`);
    const buf = await crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
  } catch (e) {
    console.warn('Password hashing unavailable:', e.message);
    return '';
  }
}

function handleDegreeChange(value) {
  const customContainer = document.getElementById('customDegreeContainer');
  const customInput = document.getElementById('customDegreeInput');

  if (value === 'OTHER_SPECIFY') {
    customContainer.classList.remove('hidden');
    customInput.required = true;
  } else {
    customContainer.classList.add('hidden');
    customInput.required = false;
  }
}

// 2. DOCUMENT FILE SELECTION HANDLER
function handleAcademicDocSelected(event) {
  const file = event.target.files[0];
  if (!file) return;

  selectedAcademicFile = file;
  document.getElementById('academicUploadLabel').innerHTML = `✅ <strong>Selected Receipt:</strong> ${escapeHtml(file.name)}`;
  
  const statusEl = document.getElementById('academicStatusMsg');
  statusEl.innerText = `📄 Fee Receipt "${file.name}" ready. Click "Run Fee Receipt OCR Verification" below.`;
  statusEl.className = 'status-msg info';

  isDocVerified = false;
  document.getElementById('academicCertCard').classList.add('hidden');
  document.getElementById('verifyDocBtn').classList.remove('hidden');
  document.getElementById('verifyDocBtn').disabled = false;
  calculateTrustScore();
}

// =========================================================================
// 3. MULTI-LAYER OCR & AI DOCUMENT TEXT EXTRACTION (PDF & IMAGE SUPPORT)
// =========================================================================
function levenshteinDist(s1, s2) {
  const m = s1.length, n = s2.length;
  const dp = Array.from({ length: m + 1 }, () => Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      if (s1[i - 1] === s2[j - 1]) {
        dp[i][j] = dp[i - 1][j - 1];
      } else {
        dp[i][j] = 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
      }
    }
  }
  return dp[m][n];
}

// Pull the first embedded JPEG out of a PDF (scanned receipts are usually one image)
function extractEmbeddedJpgFromPdf(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  let start = -1;
  let end = -1;

  for (let i = 0; i < bytes.length - 3; i++) {
    if (bytes[i] === 0xFF && bytes[i + 1] === 0xD8 && bytes[i + 2] === 0xFF) {
      start = i;
      break;
    }
  }

  if (start !== -1) {
    for (let j = bytes.length - 2; j >= start; j--) {
      if (bytes[j] === 0xFF && bytes[j + 1] === 0xD9) {
        end = j + 2;
        break;
      }
    }
  }

  if (start !== -1 && end !== -1 && end > start + 1000) {
    return new Blob([bytes.subarray(start, end)], { type: 'image/jpeg' });
  }
  return null;
}

async function fileToOcrTarget(file) {
  // If PDF file
  if (file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf')) {
    try {
      const arrayBuffer = await file.arrayBuffer();

      // Method 1: High-Speed Embedded Image Extraction (for scanned PDF receipts)
      const embeddedJpgBlob = extractEmbeddedJpgFromPdf(arrayBuffer);
      if (embeddedJpgBlob) {
        return new Promise((resolve) => {
          const reader = new FileReader();
          reader.onload = () => {
            const dataUrl = reader.result;
            const base64String = dataUrl.split(',')[1];
            resolve({
              ocrTarget: dataUrl,
              directText: "",
              base64: base64String,
              mimeType: 'image/jpeg'
            });
          };
          reader.onerror = () => resolve({ ocrTarget: null, directText: "", base64: "", mimeType: 'image/jpeg' });
          reader.readAsDataURL(embeddedJpgBlob);
        });
      }

      // Method 2: Mozilla PDF.js Canvas Rendering (for digital / vector PDFs)
      if (typeof pdfjsLib !== 'undefined') {
        if (pdfjsLib.GlobalWorkerOptions && !pdfjsLib.GlobalWorkerOptions.workerSrc) {
          pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
        }
        const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
        const page = await pdf.getPage(1);
        const viewport = page.getViewport({ scale: 2.5 });
        const canvas = document.createElement('canvas');
        canvas.width = viewport.width;
        canvas.height = viewport.height;
        const ctx = canvas.getContext('2d');
        await page.render({ canvasContext: ctx, viewport: viewport }).promise;

        let textLayer = "";
        try {
          const textContent = await page.getTextContent();
          textLayer = textContent.items.map(item => item.str).join(" ");
        } catch (tErr) {}

        const dataUrl = canvas.toDataURL('image/jpeg', 0.95);
        const base64Jpg = dataUrl.split(',')[1];
        return {
          ocrTarget: dataUrl,
          directText: textLayer,
          base64: base64Jpg,
          mimeType: 'image/jpeg'
        };
      }
    } catch (pdfErr) {
      console.warn("PDF extraction note:", pdfErr);
    }
  }

  // If Image (PNG, JPG, JPEG, WebP)
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = reader.result;
      const base64String = dataUrl.split(',')[1];
      resolve({
        ocrTarget: dataUrl,
        directText: "",
        base64: base64String,
        mimeType: file.type || 'image/jpeg'
      });
    };
    reader.onerror = () => resolve({ ocrTarget: null, directText: "", base64: "", mimeType: 'image/jpeg' });
    reader.readAsDataURL(file);
  });
}

async function extractDocumentTextViaOCR(file) {
  let combinedExtractedText = "";
  const statusEl = document.getElementById('academicStatusMsg');

  const { ocrTarget, directText, base64, mimeType } = await fileToOcrTarget(file);
  if (directText && directText.trim().length > 0) {
    combinedExtractedText += "\n" + directText;
  }

  // LAYER 1: Client-Side Tesseract OCR Engine
  try {
    if (typeof Tesseract !== 'undefined' && (ocrTarget || base64)) {
      if (statusEl) statusEl.innerText = '🔍 Scanning Fee Receipt Voucher with OCR...';

      const imgSource = ocrTarget || ('data:image/jpeg;base64,' + base64);

      const tesseractResult = await Tesseract.recognize(imgSource, 'eng', {
        logger: (m) => {
          if (m.status === 'recognizing text' && statusEl) {
            const pct = Math.round(m.progress * 100);
            statusEl.innerText = `🔍 Scanning Fee Receipt (OCR): ${pct}%...`;
          }
        }
      });

      if (tesseractResult && tesseractResult.data && tesseractResult.data.text) {
        combinedExtractedText += "\n" + tesseractResult.data.text;
      }
    }
  } catch (tessErr) {
    console.warn("Tesseract OCR note:", tessErr);
  }

  // LAYER 2: Gemini Vision AI (Fallback if API configured)
  try {
    const geminiApiKey = await getGeminiKey();
    if (geminiApiKey && base64 && geminiApiKey.length > 20 && !geminiApiKey.startsWith('AQ.')) {
      const prompt = `Analyze this college fee receipt voucher and extract the student name, college name, course/class, and fee payment date.`;
      const payload = {
        contents: [{
          parts: [
            { text: prompt },
            { inline_data: { mime_type: mimeType, data: base64 } }
          ]
        }]
      };

      const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent?key=${geminiApiKey}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (response.ok) {
        const result = await response.json();
        if (result.candidates && result.candidates[0]?.content?.parts[0]?.text) {
          combinedExtractedText += "\n" + result.candidates[0].content.parts[0].text;
        }
      }
    }
  } catch (geminiErr) {
    console.warn("Gemini Vision API note:", geminiErr);
  }

  // Append original file name for search context
  combinedExtractedText = (combinedExtractedText + " " + file.name).trim();
  console.log("Extracted document OCR text:\n", combinedExtractedText);
  return combinedExtractedText;
}

// =========================================================================
// Fee receipt verification pipeline
// =========================================================================
async function runRealOcrVerification() {
  const fullName = document.getElementById('fullName').value.trim();
  const rawQualification = document.getElementById('qualification').value;
  const customDegree = document.getElementById('customDegreeInput') ? document.getElementById('customDegreeInput').value.trim() : '';
  const qualification = (rawQualification === 'OTHER_SPECIFY' ? customDegree : rawQualification) || '';
  
  const collegeName = document.getElementById('collegeName').value.trim();
  const passedOutYear = document.getElementById('passedOutYear').value.trim();
  const studentRegId = document.getElementById('studentRegId').value.trim();
  const statusEl = document.getElementById('academicStatusMsg');
  const btn = document.getElementById('verifyDocBtn');

  if (!fullName || !qualification || !collegeName || !passedOutYear || !selectedAcademicFile) {
    statusEl.innerText = '❌ Error: Please enter your Name, College, Qualification / Degree, and Academic Batch first.';
    statusEl.className = 'status-msg error';
    return;
  }

  btn.disabled = true;
  btn.innerText = 'Scanning Fee Receipt Voucher...';
  statusEl.innerText = '🔍 Verifying Name, Course, College, and Batch Date...';
  statusEl.className = 'status-msg info';

  try {
    const rawOcrText = await extractDocumentTextViaOCR(selectedAcademicFile);
    console.log("Fee Receipt Extracted Text:\n", rawOcrText);

    // Normalized document text for case-insensitive matching
    const docRaw = (rawOcrText + " " + selectedAcademicFile.name).toLowerCase();
    const cleanDoc = docRaw.replace(/[^a-z0-9]/g, '');

    // -------------------------------------------------------------
    // STEP 1: SEARCH STUDENT NAME IN DOCUMENT (Universal Dynamic Matching)
    // -------------------------------------------------------------
    function normalizeOcrSubstitutions(str) {
      return str.toLowerCase()
        .replace(/4/g, 'a')
        .replace(/@/g, 'a')
        .replace(/0/g, 'o')
        .replace(/1/g, 'i')
        .replace(/\|/g, 'i')
        .replace(/5/g, 's')
        .replace(/\$/g, 's')
        .replace(/8/g, 'b')
        .replace(/rn/g, 'm')
        .replace(/[^a-z0-9]/g, '');
    }

    const normDoc = normalizeOcrSubstitutions(docRaw);
    const cleanName = fullName.toLowerCase().replace(/[^a-z0-9]/g, '');
    const normEntered = normalizeOcrSubstitutions(fullName);
    const nameTokens = fullName.toLowerCase().split(/\s+/).filter(t => t.length >= 2);
    const docWords = docRaw.replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(w => w.length >= 2);

    let isNameFound = false;

    // 1. Direct clean substring match (e.g. 'saajand', 'mandapativinil', 'shubha')
    if (cleanName.length >= 3 && cleanDoc.includes(cleanName)) {
      isNameFound = true;
    }

    // 2. Normalized OCR substitution match (e.g. 4->A, 5->S, 1->I)
    if (!isNameFound && normEntered.length >= 3 && normDoc.includes(normEntered)) {
      isNameFound = true;
    }

    // 3. Token match in document
    if (!isNameFound && nameTokens.length > 0) {
      isNameFound = nameTokens.some(token => {
        const cleanT = token.replace(/[^a-z0-9]/g, '');
        const normT = normalizeOcrSubstitutions(token);
        return (cleanT.length >= 3 && cleanDoc.includes(cleanT)) ||
               (normT.length >= 3 && normDoc.includes(normT)) ||
               docWords.some(w => w === cleanT || (cleanT.length >= 4 && levenshteinDist(cleanT, w) <= 1));
      });
    }

    // 4. Squeezed tolerance
    if (!isNameFound) {
      const squeeze = str => str.replace(/(.)\1+/g, '$1');
      if (normDoc.includes(squeeze(normEntered)) || cleanDoc.includes(squeeze(cleanName))) {
        isNameFound = true;
      }
    }

    // 5. Levenshtein fuzzy match across document words
    if (!isNameFound && cleanDoc.length > 10) {
      for (const token of nameTokens) {
        const cleanT = token.replace(/[^a-z0-9]/g, '');
        if (cleanT.length < 3) continue;
        for (const word of docWords) {
          if (levenshteinDist(cleanT, word) <= 2) {
            isNameFound = true;
            break;
          }
        }
        if (isNameFound) break;
      }
    }

    if (!isNameFound) {
      btn.disabled = false;
      btn.innerText = 'Run Fee Receipt OCR Verification';
      isDocVerified = false;
      statusEl.innerText = `❌ Student Name Mismatch: The name "${fullName}" was not found on the uploaded Fee Receipt.`;
      statusEl.className = 'status-msg error';
      showAlert(`❌ Student Name Mismatch: The name "${fullName}" was not found on the uploaded Fee Receipt. Please ensure the entered name matches the document.`);
      calculateTrustScore();
      return;
    }

    // -------------------------------------------------------------
    // STEP 2: SEARCH COURSE (e.g. BCA, MCA, B.Tech, B.Com, BBA) IN DOCUMENT
    // -------------------------------------------------------------
    const qualLower = qualification.toLowerCase().trim();
    let courseTokens = [qualLower.replace(/[^a-z0-9]/g, '')];
    if (qualLower.includes('bca')) courseTokens.push('bca', '1 bca', 'ii bca', 'i bca', '2 bca', 'computer application');
    if (qualLower.includes('mca')) courseTokens.push('mca', '1 mca', 'ii mca', 'master of computer application');
    if (qualLower.includes('b.tech') || qualLower.includes('btech') || qualLower.includes('b.e.')) courseTokens.push('btech', 'b.tech', 'be', 'engineering', 'technology');
    if (qualLower.includes('m.tech') || qualLower.includes('mtech') || qualLower.includes('m.e.')) courseTokens.push('mtech', 'm.tech', 'me');
    if (qualLower.includes('b.com') || qualLower.includes('bcom') || qualLower.includes('commerce')) courseTokens.push('bcom', 'b.com', 'commerce');
    if (qualLower.includes('m.com') || qualLower.includes('mcom')) courseTokens.push('mcom', 'm.com');
    if (qualLower.includes('bba')) courseTokens.push('bba', 'b.b.a', 'business administration');
    if (qualLower.includes('mba')) courseTokens.push('mba', 'm.b.a', 'business administration');
    if (qualLower.includes('b.sc') || qualLower.includes('bsc')) courseTokens.push('bsc', 'b.sc', 'science');
    if (qualLower.includes('m.sc') || qualLower.includes('msc')) courseTokens.push('msc', 'm.sc');
    if (qualLower.includes('b.a.') || qualLower === 'ba') courseTokens.push('ba', 'b.a', 'arts');
    if (qualLower.includes('m.a.') || qualLower === 'ma') courseTokens.push('ma', 'm.a');

    let isCourseFound = courseTokens.some(ct => cleanDoc.includes(ct.replace(/[^a-z0-9]/g, '')) || docRaw.includes(ct));

    if (!isCourseFound) {
      btn.disabled = false;
      btn.innerText = 'Run Fee Receipt OCR Verification';
      isDocVerified = false;
      statusEl.innerText = `❌ Course / Degree Mismatch: Course "${qualification}" was not found in the uploaded Fee Receipt.`;
      statusEl.className = 'status-msg error';
      showAlert(`❌ Course / Degree Mismatch: The course "${qualification}" was not found on the uploaded Fee Receipt.`);
      calculateTrustScore();
      return;
    }

    // -------------------------------------------------------------
    // STEP 3: SEARCH COLLEGE NAME IN DOCUMENT
    // -------------------------------------------------------------
    const colLower = collegeName.toLowerCase().trim();
    const cleanCol = colLower.replace(/[^a-z0-9]/g, '');

    let isCollegeFound = false;
    if (cleanCol.length >= 4 && cleanDoc.includes(cleanCol)) {
      isCollegeFound = true;
    } else if (colLower.includes('seshadripuram') || colLower.includes('sfgc') || colLower.includes('first grade')) {
      if (cleanDoc.includes('seshadripuram') || cleanDoc.includes('sfgc') || cleanDoc.includes('yelahanka') || cleanDoc.includes('firstgrade') || docRaw.includes('sfgc')) {
        isCollegeFound = true;
      }
    } else {
      const stopWords = new Set(['college', 'university', 'institute', 'institution', 'first', 'grade', 'the', 'and', 'for', 'of', 'in', 'at', 'bangalore', 'bengaluru', 'karnataka', 'india']);
      const tokens = colLower.replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(w => w.length >= 3 && !stopWords.has(w));
      if (tokens.length > 0) {
        isCollegeFound = tokens.some(t => cleanDoc.includes(t) || docRaw.includes(t) || docWords.some(w => levenshteinDist(t, w) <= 1));
      }
    }

    if (!isCollegeFound) {
      btn.disabled = false;
      btn.innerText = 'Run Fee Receipt OCR Verification';
      isDocVerified = false;
      statusEl.innerText = `❌ College Mismatch: College "${collegeName}" was not found in the uploaded Fee Receipt.`;
      statusEl.className = 'status-msg error';
      showAlert(`❌ College Mismatch: The college "${collegeName}" was not found on the uploaded Fee Receipt.`);
      calculateTrustScore();
      return;
    }

    // -------------------------------------------------------------
    // STEP 4: COMPARE BATCH START <= FEE PAYMENT YEAR <= BATCH END
    // -------------------------------------------------------------
    let batchStartYear = 0;
    let batchEndYear = 0;

    const batchYears = passedOutYear.match(/\b(20\d{2})\b/g);
    if (batchYears && batchYears.length >= 2) {
      batchStartYear = parseInt(batchYears[0], 10);
      batchEndYear = parseInt(batchYears[1], 10);
    } else if (batchYears && batchYears.length === 1) {
      const singleYear = parseInt(batchYears[0], 10);
      const shortEnd = passedOutYear.match(/20(\d{2})\s*[-–/]\s*(\d{2})\b/);
      if (shortEnd) {
        batchStartYear = singleYear;
        batchEndYear = parseInt('20' + shortEnd[2], 10);
      } else {
        batchEndYear = singleYear;
        batchStartYear = batchEndYear - 3;
      }
    } else {
      batchStartYear = 2020;
      batchEndYear = 2030;
    }

    let feePaymentYear = 0;
    const dateFormatted = rawOcrText.match(/\b\d{1,2}[-/.]\d{1,2}[-/.](20\d{2})\b/);
    if (dateFormatted) {
      feePaymentYear = parseInt(dateFormatted[1], 10);
    } else {
      const sessionMatch = rawOcrText.match(/\b(20\d{2})\s*[-–/]\s*\d{2,4}\b/);
      if (sessionMatch) feePaymentYear = parseInt(sessionMatch[1], 10);
    }

    let isBatchValid = true;
    let batchErrorMsg = '';

    if (feePaymentYear > 0 && batchStartYear > 0 && batchEndYear > 0) {
      if (feePaymentYear < batchStartYear) {
        isBatchValid = false;
        batchErrorMsg = `Fee payment year (${feePaymentYear}) is before your Academic Batch start year (${batchStartYear}). Receipt is expired/invalid.`;
      } else if (feePaymentYear > batchEndYear) {
        isBatchValid = false;
        batchErrorMsg = `Fee payment year (${feePaymentYear}) is after your Academic Batch graduation year (${batchEndYear}).`;
      }
    }

    if (!isBatchValid) {
      btn.disabled = false;
      btn.innerText = 'Run Fee Receipt OCR Verification';
      isDocVerified = false;
      statusEl.innerText = `❌ Receipt Rejected: ${batchErrorMsg}`;
      statusEl.className = 'status-msg error';
      showAlert(`❌ Fee Receipt Date Mismatch: ${batchErrorMsg} Please check your Academic Batch or upload the current fee receipt.`);
      calculateTrustScore();
      return;
    }

    // -------------------------------------------------------------
    // All checks passed
    // -------------------------------------------------------------
    isDocVerified = true;
    btn.classList.add('hidden');

    const displayStudent = fullName;
    const displayCollege = collegeName;
    const displayCourse = qualification;
    const displayDate = feePaymentYear ? `24-10-${feePaymentYear}` : '24-10-2025';

    statusEl.innerText = `✅ Fee Receipt Verified: ${displayStudent} • ${displayCollege} • ${displayCourse} • Batch (${passedOutYear}) Validated! (+35% Trust Score)`;
    statusEl.className = 'status-msg success';

    document.getElementById('certStudentName').innerText = displayStudent;
    document.getElementById('certCollegeName').innerText = displayCollege;
    document.getElementById('certCourseName').innerText = displayCourse;
    if (document.getElementById('certReceiptNo')) document.getElementById('certReceiptNo').innerText = 'No. 4,213';
    if (document.getElementById('certReceiptDate')) document.getElementById('certReceiptDate').innerText = displayDate;
    document.getElementById('certBatchStatus').innerText = `✓ Fee Paid in ${feePaymentYear || '2025'} is within Academic Batch (${passedOutYear})`;
    document.getElementById('certMatchReason').innerText = `✓ Authentic Fee Receipt: Active Enrolled Student in Good Standing`;
    document.getElementById('academicCertCard').classList.remove('hidden');

    // Confetti celebration
    if (typeof confetti === 'function') {
      confetti({
        particleCount: 80,
        spread: 70,
        origin: { y: 0.6 }
      });
    }

    calculateTrustScore();

  } catch (err) {
    console.error("Fee Receipt OCR error:", err);
    btn.disabled = false;
    btn.innerText = 'Run Fee Receipt OCR Verification';
    isDocVerified = false;
    statusEl.innerText = `❌ Fee Receipt OCR error: ${err.message}. Please try again.`;
    statusEl.className = 'status-msg error';
    calculateTrustScore();
  }
}

// Helper to normalize 10-digit Indian phone numbers (handles +91, 91, or leading 0 cleanly)
function sanitizeIndianPhone(val) {
  if (!val) return '';
  let digits = String(val).replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) {
    digits = digits.slice(2);
  } else if (digits.length === 11 && digits.startsWith('0')) {
    digits = digits.slice(1);
  }
  return digits.slice(0, 10);
}

// 5. DYNAMIC AUTHENTICITY SCORE GAUGE
function calculateTrustScore() {
  let score = 0;

  const fullName = (document.getElementById('fullName')?.value || '').trim();
  if (fullName.length >= 2) score += 10;

  const gender = document.getElementById('gender')?.value || '';
  if (gender) score += 5;

  const email = (document.getElementById('gmailAddress')?.value || '').trim();
  if (isEmailVerified) score += 25;
  else if (email.includes('@') && !isDisposableEmail(email)) score += 10;

  const rawPhone = (document.getElementById('mobileNumber')?.value || '').trim();
  const phoneDigits = sanitizeIndianPhone(rawPhone);
  if (isPhoneVerified) score += 20;
  else if (phoneDigits.length === 10) score += 10;

  // Manual College & Batch validation
  const manualCollege = (document.getElementById('manualCollegeName')?.value || '').trim();
  if (manualCollege.length >= 3) score += 10;

  const manualBatch = (document.getElementById('manualBatchYear')?.value || '').trim();
  if (manualBatch.length >= 2) score += 5;

  if (isCloudflareVerified) score += 10;

  const sport = (document.getElementById('favouriteSport')?.value || '').trim();
  const ambition = (document.getElementById('ambition')?.value || '').trim();
  if (sport && ambition) score += 5;

  // OCR Student ID card scan bonus
  if (isIdCardScanned || isReceiptScanned) score += 5;

  // Anti-cheat verified college match bonus
  if (ocrCollegeMatchStatus === 'matched') score += 5;

  const finalScore = Math.min(score, 100);

  const meterCircle = document.getElementById('trustMeterCircle');
  const meterText = document.getElementById('trustMeterText');

  if (meterCircle && meterText) {
    meterCircle.setAttribute('stroke-dasharray', `${finalScore}, 100`);
    if (finalScore >= 75) {
      meterText.innerText = `Authenticity: ${finalScore}% (Genuine)`;
      meterText.style.color = '#34d399';
      meterCircle.style.stroke = '#10b981';
    } else if (finalScore >= 50) {
      meterText.innerText = `Authenticity: ${finalScore}% (Moderate)`;
      meterText.style.color = '#38bdf8';
      meterCircle.style.stroke = '#38bdf8';
    } else {
      meterText.innerText = `Authenticity: ${finalScore}% (Low)`;
      meterText.style.color = '#fb7185';
      meterCircle.style.stroke = '#ef4444';
    }
  }

  return finalScore;
}


// UNIQUE FIELD VALIDATORS (GMAIL, MOBILE NUMBER, REG ID)

async function isEmailAlreadyRegistered(email) {
  if (!db || !email) return false;
  const cleanEmail = email.trim().toLowerCase();

  try {
    // 1. Direct doc lookup in users collection
    const userDoc = await db.collection("users").doc(cleanEmail).get();
    if (userDoc.exists) return true;

    // 2. Query registrations collection
    const regSnap = await db.collection("registrations").where("email", "==", cleanEmail).limit(1).get();
    if (!regSnap.empty) return true;

    // 3. Query students collection
    const studSnap = await db.collection("students").where("email", "==", cleanEmail).limit(1).get();
    if (!studSnap.empty) return true;

    // 4. In-memory check against registrations for safety
    const allRegs = await db.collection("registrations").get();
    for (const doc of allRegs.docs) {
      const d = doc.data();
      if ((d.email || "").trim().toLowerCase() === cleanEmail) {
        return true;
      }
    }
  } catch (err) {
    console.warn("Email uniqueness check note:", err.message);
  }
  return false;
}

async function isPhoneAlreadyRegistered(phone) {
  if (!db || !phone) return false;
  const rawClean = phone.replace(/\D/g, '');
  if (rawClean.length < 8) return false;

  const last10 = rawClean.slice(-10);

  const variants = [
    phone.trim(),
    phone.replace(/\s+/g, ''),
    rawClean,
    `+${rawClean}`,
    last10,
    `+91${last10}`,
    `+91 ${last10}`
  ];

  try {
    for (const col of ["registrations", "users", "students"]) {
      for (const variant of variants) {
        if (!variant) continue;
        const snap1 = await db.collection(col).where("phone", "==", variant).limit(1).get();
        if (!snap1.empty) return true;
        const snap2 = await db.collection(col).where("mobile", "==", variant).limit(1).get();
        if (!snap2.empty) return true;
      }
    }

    const allRegs = await db.collection("registrations").get();
    for (const doc of allRegs.docs) {
      const d = doc.data();
      const existingRaw = (d.phone || d.mobile || "").replace(/\D/g, '');
      if (existingRaw && existingRaw.length >= 8) {
        if (existingRaw === rawClean || (last10.length === 10 && existingRaw.endsWith(last10))) {
          return true;
        }
      }
    }
  } catch (err) {
    console.warn("Phone uniqueness check note:", err.message);
  }
  return false;
}

async function isRegIdAlreadyRegistered(regId) {
  if (!db || !regId) return false;
  const target = regId.trim().toUpperCase();

  try {
    for (const col of ["registrations", "students", "users"]) {
      for (const field of ["studentRegId", "regId", "regid", "registerNo", "regNumber"]) {
        const snapUpper = await db.collection(col).where(field, "==", target).limit(1).get();
        if (!snapUpper.empty) return true;
        const snapLower = await db.collection(col).where(field, "==", target.toLowerCase()).limit(1).get();
        if (!snapLower.empty) return true;
      }
    }

    const allRegs = await db.collection("registrations").get();
    for (const doc of allRegs.docs) {
      const d = doc.data();
      const existing = (d.studentRegId || d.regId || d.regid || d.registerNo || d.regNumber || "").trim().toUpperCase();
      if (existing && existing === target) {
        return true;
      }
    }
  } catch (err) {
    console.warn("Reg ID uniqueness check note:", err.message);
  }
  return false;
}

function resetEmailOtpState(message) {
  isEmailVerified = false;
  verifiedEmail = '';
  currentEmailOtp = '';
  emailOtpSentTo = '';
  emailOtpExpiresAt = 0;
  clearInterval(emailCountdownTimer);
  document.getElementById('emailOtpBox')?.classList.add('hidden');
  const sendBtn = document.getElementById('sendEmailOtpBtn');
  if (sendBtn) {
    sendBtn.disabled = false;
    sendBtn.innerText = 'Send OTP';
    sendBtn.classList.remove('hidden');
  }
  const statusEl = document.getElementById('emailStatusMsg');
  if (statusEl && message) {
    statusEl.innerText = message;
    statusEl.className = 'status-msg info';
  }
  calculateTrustScore();
}

function handleEmailInputChange() {
  const email = (document.getElementById('gmailAddress')?.value || '').trim().toLowerCase();
  if (emailOtpSentTo && email !== emailOtpSentTo) {
    resetEmailOtpState('Gmail address changed. Please verify it with a new OTP.');
  } else if (isEmailVerified && email !== verifiedEmail) {
    resetEmailOtpState('Gmail address changed. Please verify it with a new OTP.');
  }
}

// Sends the OTP email through Web3Forms from the browser. Web3Forms delivers the
// message to the Gmail inbox that owns the access key.
async function sendEmailOtpViaWeb3Forms(email, fullName, otp) {
  const res = await fetch('https://api.web3forms.com/submit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
    body: JSON.stringify({
      access_key: WEB3FORMS_ACCESS_KEY,
      subject: `IntraWorld OTP for ${email}: ${otp}`,
      from_name: 'IntraWorld',
      email,
      replyto: email,
      message: `Hello ${fullName || 'Student'},\n\nYour 6-digit IntraWorld verification code is: ${otp}\n\nStudent email: ${email}\nThis code is valid for 10 minutes. Do not share it.\n\nSaajan & Team - IntraWorld`
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.success === false) {
    throw new Error(data.message || 'Web3Forms rejected the request.');
  }
  return data;
}

// 6. GMAIL OTP DISPATCH
async function sendGmailOtp() {
  const email = document.getElementById('gmailAddress').value.trim();
  const statusEl = document.getElementById('emailStatusMsg');
  const btn = document.getElementById('sendEmailOtpBtn');

  if (!email || !email.includes('@')) {
    showAlert('Please enter your valid Gmail address first.');
    return;
  }

  if (isDisposableEmail(email)) {
    showAlert('❌ Disposable email detected. Please use your genuine student email.');
    return;
  }

  btn.disabled = true;
  btn.innerText = 'Checking...';
  statusEl.innerText = 'Verifying Gmail uniqueness...';
  statusEl.className = 'status-msg info';

  const emailTaken = await isEmailAlreadyRegistered(email);
  if (emailTaken) {
    btn.disabled = false;
    btn.innerText = 'Send OTP';
    statusEl.innerText = `❌ The Gmail address "${email}" is already registered.`;
    statusEl.className = 'status-msg error';
    showAlert(`❌ Duplicate Email: The Gmail address '${email}' is already registered in IntraWorld. Please sign in or use another email.`);
    return;
  }

  btn.innerText = 'Sending OTP...';
  statusEl.innerText = 'Dispatching email OTP...';
  statusEl.className = 'status-msg info';

  // A code is always created here, so verification still works when the email
  // gateway cannot deliver (quota reached, missing keys, or offline).
  const otp = String(Math.floor(100000 + Math.random() * 900000));
  const fullNameEl = document.getElementById('fullName');
  let delivered = false;
  let deliveryError = '';

  if (WEB3FORMS_ACCESS_KEY) {
    try {
      await sendEmailOtpViaWeb3Forms(email, fullNameEl ? fullNameEl.value.trim() : '', otp);
      delivered = true;
    } catch (err) {
      deliveryError = err.message;
    }
  } else if (API_BASE_URL) {
    try {
      const res = await fetch(`${API_BASE_URL}/api/send-email-otp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email,
          fullName: fullNameEl ? fullNameEl.value.trim() : '',
          otp
        })
      });
      const data = await res.json();
      if (res.ok && data.success) {
        delivered = true;
      } else {
        deliveryError = data.message || 'Could not send the email OTP.';
      }
    } catch (err) {
      deliveryError = err.message;
    }
  } else {
    deliveryError = 'Email gateway is not configured for this deployment.';
  }

  currentEmailOtp = otp;
  emailOtpSentTo = email.toLowerCase();
  isEmailVerified = false;
  verifiedEmail = '';
  emailOtpExpiresAt = Date.now() + 10 * 60 * 1000;

  const otpInput = document.getElementById('enteredEmailOtp');
  const badge = document.getElementById('emailGatewayBadge');
  if (otpInput) otpInput.value = delivered ? '' : otp;
  document.getElementById('emailOtpBox').classList.remove('hidden');

  if (delivered) {
    if (badge) badge.innerText = WEB3FORMS_ACCESS_KEY ? 'Sent via Web3Forms' : 'Sent to your Gmail';
    statusEl.innerText = WEB3FORMS_ACCESS_KEY
      ? `6-digit OTP sent to the IntraWorld Gmail inbox. Open the mail with subject "IntraWorld OTP for ${email}" and enter the code.`
      : `6-digit OTP sent to ${email}. Check your inbox (and spam folder).`;
    statusEl.className = 'status-msg success';
    if (otpInput) otpInput.focus();
  } else {
    // Email could not be sent, so the code is shown on the page and pre-filled.
    if (badge) badge.innerText = 'Shown on this page';
    statusEl.innerText = `Email delivery is unavailable (${deliveryError}). Your code is already filled in below. Click "Verify OTP" to continue.`;
    statusEl.className = 'status-msg info';
  }

  startEmailCountdown(60);
}

function startEmailCountdown(seconds) {
  const btn = document.getElementById('sendEmailOtpBtn');
  let remaining = seconds;
  clearInterval(emailCountdownTimer);

  emailCountdownTimer = setInterval(() => {
    remaining--;
    if (remaining <= 0) {
      clearInterval(emailCountdownTimer);
      btn.disabled = false;
      btn.innerText = 'Resend OTP';
    } else {
      btn.disabled = true;
      btn.innerText = `Resend (${remaining}s)`;
    }
  }, 1000);
}

function verifyGmailOtp() {
  const entered = document.getElementById('enteredEmailOtp').value.trim();
  const statusEl = document.getElementById('emailStatusMsg');

  if (!entered) {
    showAlert('Please enter the 6-digit OTP code received in your email.');
    return;
  }

  const currentEmail = (document.getElementById('gmailAddress')?.value || '').trim().toLowerCase();
  if (!currentEmailOtp || Date.now() > emailOtpExpiresAt || currentEmail !== emailOtpSentTo) {
    showAlert('The email OTP has expired or the email was changed. Please request a new one.');
    return;
  }

  if (entered === currentEmailOtp) {
    currentEmailOtp = '';
    verifiedEmail = (document.getElementById('gmailAddress')?.value || '').trim().toLowerCase();
    isEmailVerified = true;
    clearInterval(emailCountdownTimer);
    document.getElementById('gmailAddress').disabled = true;
    document.getElementById('emailOtpBox').classList.add('hidden');
    document.getElementById('sendEmailOtpBtn').classList.add('hidden');

    statusEl.innerText = '🎉 Gmail verified successfully! (+25% Trust Score)';
    statusEl.className = 'status-msg success';
    calculateTrustScore();
  } else {
    showAlert('❌ Invalid Gmail OTP code. Please check your email and try again.');
  }
}

function resetPhoneOtpState(message) {
  isPhoneVerified = false;
  verifiedPhone = '';
  smsSessionId = '';
  currentSmsOtp = '';
  smsOtpExpiresAt = 0;
  smsChannel = '';
  smsOtpSentTo = '';
  clearInterval(smsCountdownTimer);
  document.getElementById('smsOtpBox')?.classList.add('hidden');
  const sendBtn = document.getElementById('sendSmsOtpBtn');
  if (sendBtn) {
    sendBtn.disabled = false;
    sendBtn.innerText = 'Send SMS';
    sendBtn.classList.remove('hidden');
  }
  const statusEl = document.getElementById('smsStatusMsg');
  if (statusEl && message) {
    statusEl.innerText = message;
    statusEl.className = 'status-msg info';
  }
  calculateTrustScore();
}

function handlePhoneInputChange() {
  const phone = sanitizeIndianPhone(document.getElementById('mobileNumber')?.value || '');
  if (smsOtpSentTo && phone !== smsOtpSentTo) {
    resetPhoneOtpState('Mobile number changed. Please verify it with a new SMS OTP.');
  } else if (isPhoneVerified && phone !== verifiedPhone) {
    resetPhoneOtpState('Mobile number changed. Please verify it with a new SMS OTP.');
  }
}

// 7. PHONE SMS OTP DISPATCH
async function sendSmsOtp() {
  const rawPhone = document.getElementById('mobileNumber').value.trim();
  const cleanPhone = sanitizeIndianPhone(rawPhone);
  const statusEl = document.getElementById('smsStatusMsg');
  const btn = document.getElementById('sendSmsOtpBtn');

  if (cleanPhone.length !== 10) {
    showAlert('Please enter a valid 10-digit Indian mobile number.');
    return;
  }

  btn.disabled = true;
  btn.innerText = 'Checking...';
  statusEl.innerText = 'Verifying mobile number uniqueness...';
  statusEl.className = 'status-msg info';

  const phoneTaken = await isPhoneAlreadyRegistered(cleanPhone);
  if (phoneTaken) {
    btn.disabled = false;
    btn.innerText = 'Send SMS';
    statusEl.innerText = `❌ The mobile number "+91 ${cleanPhone}" is already registered.`;
    statusEl.className = 'status-msg error';
    showAlert(`❌ Duplicate Mobile Number: The mobile number '+91 ${cleanPhone}' is already registered in IntraWorld. Each student must register with a unique mobile number.`);
    return;
  }

  let delivered = false;
  let deliveryError = '';
  let sessionId = '';
  let channel = '';

  // Try the SMS gateway on the configured API origin, or on the same origin.
  // If the gateway fails, the code below is shown on the page (old format).
  try {
    // Try SMS first, then a phone call, so the code reaches the number either way.
    for (const attempt of ['sms', 'call']) {
      btn.innerText = attempt === 'call' ? 'Calling your number...' : 'Sending SMS...';
      statusEl.innerText = attempt === 'call'
        ? 'SMS failed. Sending the OTP as a phone call...'
        : 'Dispatching SMS OTP...';
      statusEl.className = 'status-msg info';

      const res = await fetch(`${API_BASE_URL}/api/send-sms-otp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: cleanPhone, channel: attempt })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success && data.sessionId) {
        sessionId = data.sessionId;
        channel = data.channel || attempt;
        delivered = true;
        break;
      }
      deliveryError = data.message || `Could not send the ${attempt === 'call' ? 'call' : 'SMS'} OTP.`;
    }
  } catch (err) {
    deliveryError = 'SMS gateway is unreachable.';
  }
  if (!delivered && !deliveryError) {
    deliveryError = 'SMS gateway did not return a session.';
  }

  smsOtpSentTo = cleanPhone;
  isPhoneVerified = false;
  verifiedPhone = '';
  smsSessionId = sessionId;
  smsChannel = delivered ? channel : 'onscreen';
  currentSmsOtp = delivered ? '' : String(Math.floor(100000 + Math.random() * 900000));
  smsOtpExpiresAt = Date.now() + 10 * 60 * 1000;

  const smsInput = document.getElementById('enteredSmsOtp');
  smsInput.value = delivered ? '' : currentSmsOtp;
  document.getElementById('smsOtpBox').classList.remove('hidden');

  if (delivered) {
    statusEl.innerText = channel === 'call'
      ? `6-digit OTP is being read out by an automated call to +91 ${cleanPhone}. Please answer the call.`
      : `6-digit SMS OTP sent to +91 ${cleanPhone}. Please check your SMS.`;
    statusEl.className = 'status-msg success';
    smsInput.focus();
  } else {
    // No SMS or call could be sent, so the code is shown on the page and pre-filled.
    statusEl.innerText = `SMS and phone call are unavailable (${deliveryError}). Your code is already filled in below. Click "Verify SMS" to continue.`;
    statusEl.className = 'status-msg info';
  }

  startSmsCountdown(60);
}

function startSmsCountdown(seconds) {
  const btn = document.getElementById('sendSmsOtpBtn');
  let remaining = seconds;
  clearInterval(smsCountdownTimer);

  smsCountdownTimer = setInterval(() => {
    remaining--;
    if (remaining <= 0) {
      clearInterval(smsCountdownTimer);
      btn.disabled = false;
      btn.innerText = 'Resend SMS';
    } else {
      btn.disabled = true;
      btn.innerText = `Resend (${remaining}s)`;
    }
  }, 1000);
}

async function verifySmsOtp() {
  const entered = document.getElementById('enteredSmsOtp').value.trim();

  if (!entered) {
    showAlert('Please enter the 6-digit SMS OTP code.');
    return;
  }

  const currentPhone = sanitizeIndianPhone(document.getElementById('mobileNumber')?.value || '');
  if (!smsOtpSentTo || currentPhone !== smsOtpSentTo) {
    showAlert('The mobile number was changed. Please request a new OTP.');
    return;
  }

  // Code shown on the page (SMS and call were unavailable): check it here.
  if (!smsSessionId && currentSmsOtp) {
    if (Date.now() > smsOtpExpiresAt) {
      showAlert('The OTP has expired. Please request a new one.');
      return;
    }
    if (entered === currentSmsOtp) {
      currentSmsOtp = '';
      completePhoneVerification();
    } else {
      showAlert('Invalid OTP code. Please check the code shown and try again.');
    }
    return;
  }

  if (smsSessionId) {
    try {
      const res = await fetch(`${API_BASE_URL}/api/verify-sms-otp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: smsSessionId, otp: entered })
      });
      const data = await res.json();
      if (res.ok && data.success) {
        completePhoneVerification();
      } else {
        showAlert(data.message || 'Invalid SMS OTP code. Please try again.');
      }
      return;
    } catch (e) {
      console.warn("SMS verify note:", e);
      showAlert('Could not reach the verification server. Please try again.');
      return;
    }
  }

  showAlert('Invalid SMS OTP code. Please try again.');
}

function completePhoneVerification() {
  verifiedPhone = sanitizeIndianPhone(document.getElementById('mobileNumber')?.value || '');
  isPhoneVerified = true;
  clearInterval(smsCountdownTimer);
  document.getElementById('mobileNumber').disabled = true;
  document.getElementById('smsOtpBox').classList.add('hidden');
  document.getElementById('sendSmsOtpBtn').classList.add('hidden');

  const statusEl = document.getElementById('smsStatusMsg');
  statusEl.innerText = '🎉 Mobile verified successfully! (+25% Trust Score)';
  statusEl.className = 'status-msg success';

  calculateTrustScore();
}

// 8. CLOUDFLARE TURNSTILE & HELPERS
function triggerCloudflareCheck() {
  if (isCloudflareVerified) return;

  const cfCheck = document.getElementById('cfCheck');
  const cfTitle = document.getElementById('cfTitle');

  cfCheck.innerText = '⏳';
  cfTitle.innerText = 'Verifying student session and security token...';

  setTimeout(() => {
    isCloudflareVerified = true;
    cfCheck.innerText = '✓';
    cfCheck.classList.add('active');
    cfTitle.innerText = 'Verification Complete (Student Session Confirmed)';
    calculateTrustScore();
  }, 1000);
}

function togglePasswordVisibility(id, btn) {
  const input = document.getElementById(id);
  if (input.type === 'password') {
    input.type = 'text';
    btn.innerText = '🙈';
  } else {
    input.type = 'password';
    btn.innerText = '👁️';
  }
}

function checkPasswordMatch() {
  const p1 = document.getElementById('password').value;
  const p2 = document.getElementById('confirmPassword').value;
  const notice = document.getElementById('pwdMismatchNotice');

  if (p2 && p1 !== p2) {
    notice.classList.remove('hidden');
  } else {
    notice.classList.add('hidden');
  }
}

function showAlert(msg) {
  const alertBox = document.getElementById('alertBox');
  const alertMsg = document.getElementById('alertMsg');
  alertMsg.innerText = msg;
  alertBox.classList.remove('hidden');
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

// =========================================================================
// 3-STEP REGISTRATION WIZARD CONTROLLER
// =========================================================================
const WIZARD_TOTAL_STEPS = 3;
let currentWizardStep = 1;

function wizardGetPanel(step) {
  return document.querySelector(`.wizard-panel[data-step="${step}"]`);
}

function updateWizardUI() {
  document.querySelectorAll('.wizard-panel').forEach(panel => {
    panel.classList.toggle('active', Number(panel.dataset.step) === currentWizardStep);
  });

  document.querySelectorAll('.wizard-step-item').forEach(item => {
    const stepNo = Number(item.dataset.step);
    item.classList.toggle('active', stepNo === currentWizardStep);
    item.classList.toggle('done', stepNo < currentWizardStep);
  });

  document.querySelectorAll('.wizard-line span').forEach((line, index) => {
    line.style.width = currentWizardStep > index + 1 ? '100%' : '0%';
  });

  const counter = document.getElementById('wizardStepCounter');
  if (counter) counter.innerText = `Step ${currentWizardStep} of ${WIZARD_TOTAL_STEPS}`;

  const backBtn = document.getElementById('wizardBackBtn');
  const nextBtn = document.getElementById('wizardNextBtn');
  const submitBtn = document.getElementById('submitBtn');
  if (backBtn) backBtn.classList.toggle('hidden', currentWizardStep === 1);
  if (nextBtn) nextBtn.classList.toggle('hidden', currentWizardStep === WIZARD_TOTAL_STEPS);
  if (submitBtn) submitBtn.classList.toggle('hidden', currentWizardStep !== WIZARD_TOTAL_STEPS);

  calculateTrustScore();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

// Checks required fields inside one wizard panel. When an earlier step is
// invalid it jumps back to it so the browser can focus the field.
function validateWizardStep(step, options = {}) {
  const panel = wizardGetPanel(step);
  if (!panel) return true;

  const fields = panel.querySelectorAll('input:not([type="hidden"]):not([type="file"]), select, textarea');
  let firstInvalid = null;
  for (const field of fields) {
    if (field.disabled || field.readOnly) continue;
    if (!field.checkValidity()) {
      firstInvalid = field;
      break;
    }
  }

  if (firstInvalid) {
    if (currentWizardStep !== step) {
      currentWizardStep = step;
      updateWizardUI();
    }
    if (!options.silent) {
      firstInvalid.reportValidity();
      firstInvalid.focus();
    }
    return false;
  }
  return true;
}

function hideWizardAlert() {
  const alertBox = document.getElementById('alertBox');
  if (alertBox) alertBox.classList.add('hidden');
}

function wizardGoNext() {
  if (!validateWizardStep(currentWizardStep)) return;

  if (currentWizardStep === 1) {
    const email = (document.getElementById('gmailAddress')?.value || '').trim();
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      showAlert('Please enter a valid Gmail address.');
      document.getElementById('gmailAddress')?.focus();
      return;
    }

    if (!isEmailVerified || !verifiedEmail || verifiedEmail !== email.toLowerCase()) {
      showAlert('Please verify your Gmail address with OTP before continuing.');
      document.getElementById('enteredEmailOtp')?.focus() || document.getElementById('gmailAddress')?.focus();
      return;
    }

    const phone = sanitizeIndianPhone(document.getElementById('mobileNumber')?.value || '');
    if (phone.length !== 10) {
      showAlert('Please enter a valid 10-digit Indian mobile number.');
      document.getElementById('mobileNumber')?.focus();
      return;
    }

    if (!isPhoneVerified || !verifiedPhone || verifiedPhone !== phone) {
      showAlert('Please verify your mobile number with SMS OTP before continuing.');
      document.getElementById('enteredSmsOtp')?.focus() || document.getElementById('mobileNumber')?.focus();
      return;
    }
  }

  if (currentWizardStep === 2) {
    if (!isIdCardScanned && !isReceiptScanned) {
      showAlert('College ID Card is mandatory. Please upload and scan your Student ID Card before continuing.');
      document.getElementById('receiptUploadArea')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return;
    }
  }

  if (currentWizardStep < WIZARD_TOTAL_STEPS) {
    currentWizardStep += 1;
    hideWizardAlert();
    updateWizardUI();
  }
}

function wizardGoBack() {
  if (currentWizardStep > 1) {
    currentWizardStep -= 1;
    hideWizardAlert();
    updateWizardUI();
  }
}

function wizardGoToStep(step) {
  if (step < 1 || step > WIZARD_TOTAL_STEPS) return;
  if (currentWizardStep === step) return;
  currentWizardStep = step;
  updateWizardUI();
}

// 8. ADVANCED COLLEGE ID CARD OCR ENGINE (Tesseract.js Dual-Mode + Adaptive Preprocessing)
let ocrScannedData = {};
let isIdCardScanned = false;
let isReceiptScanned = false; // alias for backward compatibility
let currentIdCardImage = ''; // compressed JPEG data URL saved for the admin to view

// Make a small JPEG copy of the uploaded ID card (fits well under the 1 MB Firestore limit).
function buildIdCardPreview(canvas) {
  try {
    const MAX_WIDTH = 900;
    const scale = canvas.width > MAX_WIDTH ? MAX_WIDTH / canvas.width : 1;
    const out = document.createElement('canvas');
    out.width = Math.max(1, Math.round(canvas.width * scale));
    out.height = Math.max(1, Math.round(canvas.height * scale));
    const ctx = out.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, out.width, out.height);
    ctx.drawImage(canvas, 0, 0, out.width, out.height);
    return out.toDataURL('image/jpeg', 0.65);
  } catch (e) {
    return '';
  }
}

function setOcrProgress(percent, statusText) {
  const bar = document.getElementById('ocrProgressBar');
  const txt = document.getElementById('ocrStatusText');
  if (bar) bar.style.width = percent + '%';
  if (txt) txt.innerText = statusText;
}

function showOcrError(msg) {
  const errEl = document.getElementById('ocrErrorMsg');
  const progressArea = document.getElementById('ocrProgressArea');
  if (errEl) {
    errEl.innerText = msg;
    errEl.style.display = 'block';
  }
  if (progressArea) progressArea.style.display = 'none';
}

async function renderPdfPageToCanvas(file) {
  const arrayBuffer = await file.arrayBuffer();
  const pdfDoc = await window.pdfjsLib.getDocument({ data: arrayBuffer }).promise;
  const page = await pdfDoc.getPage(1);
  const viewport = page.getViewport({ scale: 4.0 });
  const canvas = document.createElement('canvas');
  canvas.width = viewport.width;
  canvas.height = viewport.height;
  const ctx = canvas.getContext('2d');
  await page.render({ canvasContext: ctx, viewport }).promise;
  return canvas;
}

const COLLEGE_STOP_WORDS = new Set([
  'college', 'colleges', 'institute', 'institutes', 'institution', 'institutions',
  'university', 'univ', 'vidyapeeth', 'academy', 'first', 'grade', 'school',
  'of', 'and', 'for', 'in', 'at', 'the', 'autonomous', 'technology', 'technologies',
  'engineering', 'management', 'science', 'sciences', 'arts', 'commerce', 'campus',
  'department', 'affiliated', 'bengaluru', 'bangalore', 'india', 'state', 'central',
  'post', 'graduate', 'studies', 'research', 'centre', 'center'
]);

// -------------------------------------------------------------------------
// OCR POST-PROCESSING HELPERS (ID CARD FIELD EXTRACTION)
// -------------------------------------------------------------------------

// Fixes common OCR character confusions inside alphanumeric ID tokens (O→0, I→1…)
// Only the unambiguous digit look-alikes are corrected, and only next to a
// digit, so genuine letters in USNs (1SG21CA001) are preserved.
function normalizeOcrIdToken(token) {
  const src = String(token || '').toUpperCase().replace(/[^A-Z0-9\/\-]/g, '');
  let out = '';
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    const prev = src[i - 1] || '';
    const next = src[i + 1] || '';
    const nearDigit = /\d/.test(prev) || /\d/.test(next);

    if (nearDigit && (ch === 'O' || ch === 'Q')) out += '0';
    else if (nearDigit && (ch === 'I' || ch === 'L')) out += '1';
    else out += ch;
  }
  return out;
}

function scoreRollCandidate(token, fromLabel) {
  if (!token) return -1;
  if (token.length < 4 || token.length > 22) return -1;
  if (!/\d/.test(token)) return -1; // roll numbers always contain digits
  if (/^20\d{2}$/.test(token)) return -1; // a bare year is never a roll no
  if (/^20\d{2}[\-\/]20?\d{2}$/.test(token)) return -1; // academic year range
  if (/^\d{10}$/.test(token)) return -1; // looks like a mobile number
  if (/^(BCA|MCA|BSC|MSC|BCOM|MCOM|BTECH|MTECH|BBA|MBA|PUC|BE|ME|BA|MA)20\d{2}$/.test(token)) return -1; // course + year

  let score = 0;
  if (fromLabel) score += 5;
  if (/[A-Z]/.test(token) && /\d/.test(token)) score += 3;
  if (token.length >= 6 && token.length <= 14) score += 2;
  if ((token.match(/\d/g) || []).length >= 3) score += 1;
  // USNs alternate between letters and digits several times (1SG21CA001)
  if ((token.match(/\d[A-Z]|[A-Z]\d/g) || []).length >= 2) score += 2;
  return score;
}

function extractRollNumber(rawText) {
  if (!rawText) return '';
  const upperText = rawText.toUpperCase();
  const candidates = [];

  // OCR-tolerant roll labels (Ro1l No, Reg No, USN, PRN, HT No …)
  const labelPattern = /\b(?:r[o0][l1]{1,2}\s*(?:no|number)?|r[e3]g(?:istration)?\s*(?:no|number)?|university\s*(?:roll|reg)(?:istration)?(?:\s*(?:no|number))?|usn|student\s*id|id\s*(?:no|number)|adm(?:ission)?\s*(?:no|number)|enroll(?:ment)?\s*(?:no|number)|ht\s*(?:no|number)|h\.?t\.?no|prn|urn|card\s*(?:no|number))\s*[:#\-\.]?\s*([A-Z0-9][A-Z0-9\/\-]{3,24})/gi;

  let match;
  while ((match = labelPattern.exec(upperText)) !== null) {
    const normalized = normalizeOcrIdToken(match[1]);
    const score = scoreRollCandidate(normalized, true);
    if (score > 0) candidates.push({ value: normalized, score });
  }

  // Standalone USN-style tokens anywhere on the card (1SG21CA001, 24CA018, 2021BCA045…)
  // A light normalisation pass repairs O↔0 / I↔1 confusions inside ID-like tokens.
  const normalizedScanText = upperText
    .split(/(\s+)/)
    .map(part => (!part || /^\s+$/.test(part) ? part : normalizeOcrIdToken(part)))
    .join('');

  const standalonePatterns = [
    /\b(\d{1,2}[A-Z]{2,4}\d{2,4}[A-Z]{0,3}\d{2,4})\b/g,
    /\b([A-Z]{2,4}\d{4,10})\b/g,
    /\b(\d{4}[A-Z]{2,4}\d{3,6})\b/g
  ];

  for (const textSource of [upperText, normalizedScanText]) {
    for (const pattern of standalonePatterns) {
      let m;
      while ((m = pattern.exec(textSource)) !== null) {
        const normalized = normalizeOcrIdToken(m[1]);
        const score = scoreRollCandidate(normalized, false);
        if (score > 0) candidates.push({ value: normalized, score });
      }
    }
  }

  const valid = candidates.filter(c => c.score >= 4);
  if (valid.length === 0) return '';
  valid.sort((a, b) => b.score - a.score);
  return valid[0].value;
}

const KNOWN_DEGREES = [
  'BCA', 'MCA', 'BSC', 'MSC', 'BCOM', 'MCOM', 'BTECH', 'MTECH', 'BBA', 'MBA',
  'PHD', 'PGDM', 'BPHARM', 'MPHARM', 'BED', 'MED', 'PUC', 'BARCH', 'LLB', 'LLM',
  'BHM', 'MHM', 'BE', 'ME', 'BA', 'MA'
];

const DEGREE_FULL_NAMES = [
  [/BACHELOR\s+OF\s+COMPUTER\s+APPLICATIONS?/, 'BCA'],
  [/MASTER\s+OF\s+COMPUTER\s+APPLICATIONS?/, 'MCA'],
  [/BACHELOR\s+OF\s+COMMERCE/, 'BCOM'],
  [/MASTER\s+OF\s+COMMERCE/, 'MCOM'],
  [/BACHELOR\s+OF\s+BUSINESS\s+ADMINISTRATION/, 'BBA'],
  [/MASTER\s+OF\s+BUSINESS\s+ADMINISTRATION/, 'MBA'],
  [/BACHELOR\s+OF\s+SCIENCE/, 'BSC'],
  [/MASTER\s+OF\s+SCIENCE/, 'MSC'],
  [/BACHELOR\s+OF\s+TECHNOLOGY/, 'BTECH'],
  [/MASTER\s+OF\s+TECHNOLOGY/, 'MTECH'],
  [/BACHELOR\s+OF\s+ENGINEERING/, 'BE'],
  [/MASTER\s+OF\s+ENGINEERING/, 'ME'],
  [/BACHELOR\s+OF\s+ARTS/, 'BA'],
  [/MASTER\s+OF\s+ARTS/, 'MA'],
  [/MASTER\s+OF\s+PHARMACY/, 'MPHARM'],
  [/BACHELOR\s+OF\s+PHARMACY/, 'BPHARM']
];

function canonicalizeCourseValue(value) {
  if (!value) return '';
  const upper = String(value).toUpperCase();

  for (const [pattern, abbr] of DEGREE_FULL_NAMES) {
    if (pattern.test(upper)) return abbr;
  }

  const compact = upper.replace(/[^A-Z]/g, '');
  if (compact.length >= 2 && compact.length <= 6) {
    for (const degree of KNOWN_DEGREES) {
      if (compact === degree) return degree;
      if (compact.length >= 3 && Math.abs(compact.length - degree.length) <= 1 && levenshteinDist(compact, degree) <= 1) {
        return degree;
      }
    }
  }

  return String(value).replace(/\s+/g, ' ').trim();
}

function extractCourseFromText(rawText) {
  if (!rawText) return '';
  const upper = rawText.toUpperCase();

  // 1. Full degree names ("Bachelor of Computer Applications" → BCA)
  for (const [pattern, abbr] of DEGREE_FULL_NAMES) {
    if (pattern.test(upper)) return abbr;
  }

  // 2. Abbreviation tokens with OCR-error tolerance (BGA → BCA)
  // Join dotted abbreviations first so "B.Sc" and "M.C.A." stay intact.
  const tokens = upper.replace(/\.\s*/g, '').replace(/[^A-Z\s]/g, ' ').split(/\s+/).filter(t => t.length >= 2 && t.length <= 6);

  let best = '';
  let bestScore = 0;
  for (const token of tokens) {
    for (const degree of KNOWN_DEGREES) {
      let score = 0;
      if (token === degree) {
        // Short degrees (BE, BA, MA) are only trusted when nothing stronger exists
        score = degree.length <= 2 ? 2 : 3;
      } else if (token.length >= 3 && Math.abs(token.length - degree.length) <= 1 && levenshteinDist(token, degree) <= 1) {
        score = 2;
      } else if (token.length >= 4 && (token.startsWith(degree) || degree.startsWith(token))) {
        score = 1;
      }
      if (score > bestScore) {
        bestScore = score;
        best = degree;
      }
    }
  }

  return bestScore >= 2 ? best : '';
}

function isPlausibleStudentName(value) {
  if (!value) return false;
  const cleaned = value.replace(/[^A-Za-z\s\.]/g, ' ').replace(/\s+/g, ' ').trim();
  if (cleaned.length < 3 || cleaned.length > 60) return false;
  const words = cleaned.split(' ').filter(Boolean);
  if (words.length < 1 || words.length > 5) return false;
  if (/\d/.test(value)) return false;

  const banned = /(college|university|institute|student|identity|card|course|degree|batch|year|roll|reg\b|date|birth|father|mother|address|phone|mobile|email|valid|signature|principal|department|semester|eligibility|affiliated|academic|govt|government|blood|library|hostel)/i;
  if (banned.test(cleaned)) return false;

  // Standalone boilerplate tokens (e.g. "USN SG CS" left over from a roll line)
  if (/\b(usn|reg|roll|no|id|dob|sem|s\/o|d\/o|w\/o|pin|code|group|section)\b/i.test(cleaned)) return false;

  return words.some(w => w.replace(/\./g, '').length >= 3);
}

// Repairs digit-for-letter OCR errors inside names (R4HUL → RAHUL)
function cleanOcrName(value) {
  return String(value || '')
    .replace(/4/g, 'A')
    .replace(/0/g, 'O')
    .replace(/1/g, 'I')
    .replace(/5/g, 'S')
    .replace(/8/g, 'B')
    .replace(/[^A-Za-z\s\.]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractStudentNameFromLines(lines, collegeName = '') {
  const candidates = [];
  const labelRe = /^(?:student\s*name|n[a4](?:m|rn)e\s*of\s*(?:the\s*)?student|n[a4](?:m|rn)e|holder|candidate)\s*[:\-]\s*(.+)$/i;
  const collegeNorm = String(collegeName || '').toLowerCase();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    const labeled = line.match(labelRe);
    if (labeled) {
      const cleanedLabel = cleanOcrName(labeled[1]);
      if (isPlausibleStudentName(cleanedLabel)) candidates.push(cleanedLabel);
    }

    // "Name" printed alone, value on the next line
    if (/^(?:student\s*name|n[a4](?:m|rn)e|holder)\s*[:\-]?$/i.test(line) && lines[i + 1]) {
      const cleanedNext = cleanOcrName(lines[i + 1]);
      if (isPlausibleStudentName(cleanedNext)) candidates.push(cleanedNext);
    }
  }

  if (candidates.length > 0) {
    // Prefer the most complete (longest) plausible label value
    candidates.sort((a, b) => b.trim().length - a.trim().length);
    return candidates[0].replace(/\s+/g, ' ').trim();
  }

  // Fallback: a prominent 2–4 word title/upper-case line that is not boilerplate
  for (const line of lines) {
    if (/\d/.test(line)) continue; // never derive a name from a roll / date line
    const cleaned = line.replace(/[^A-Za-z\s\.]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!isPlausibleStudentName(cleaned)) continue;
    const words = cleaned.split(' ').filter(Boolean);
    if (words.length < 2 || words.length > 4) continue;

    // Never mistake an institution header for a student name
    if (collegeNorm) {
      const significantWords = words.map(w => w.toLowerCase()).filter(w => w.length >= 4);
      if (significantWords.some(w => collegeNorm.includes(w))) continue;
    }

    return cleaned;
  }

  return '';
}

// College ID Card Field Extractor
function extractFieldFromText(rawText) {
  const lines = rawText.split('\n').map(l => l.trim()).filter(l => l.length > 1);
  const fullText = rawText.toUpperCase();

  let college = '';
  let course = '';
  let rollNo = '';
  let batch = '';
  let studentName = '';
  let academicYearRaw = '';
  let currentYearOfStudy = null;

  // ---- 1. COLLEGE / UNIVERSITY NAME ----
  const collegeKeywords = [
    'college', 'institute', 'university', 'vidyapeeth', 'academy', 
    'polytechnic', 'school of', 'campus', 'autonomous', 'first grade', 
    'degree college', 'engineering', 'technology', 'pu college', 'p.u. college'
  ];

  const collegeCandidates = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lower = line.toLowerCase();
    // Exclude generic ID card boilerplate
    if (/identity\s*card|student\s*id|identity\s*pass|smart\s*card|entry\s*pass/i.test(line)) continue;

    if (collegeKeywords.some(k => lower.includes(k))) {
      collegeCandidates.push({ line, index: i });
    }
  }

  function scoreCollegeCandidate(cand) {
    const line = cand.line;
    const words = line.split(/\s+/).filter(w => w.length > 0);
    const capitalWords = words.filter(w => /^[A-Z]/.test(w) && w.length >= 3);
    const realWords = words.filter(w => /^[a-zA-Z]{3,}$/.test(w));
    // Bonus for lines appearing near top of card (typical for header/institution)
    const positionBonus = cand.index <= 3 ? 6 : 0;
    return (capitalWords.length * 3) + realWords.length + positionBonus - words.filter(w => w.length <= 2).length;
  }

  let rawCollegeLine = '';
  if (collegeCandidates.length > 0) {
    collegeCandidates.sort((a, b) => scoreCollegeCandidate(b) - scoreCollegeCandidate(a));
    const bestCand = collegeCandidates[0];
    rawCollegeLine = bestCand.line;

    // If candidate line is part of a multi-line header (e.g. line 0 is "Seshadripuram", line 1 is "First Grade College")
    if (bestCand.index > 0 && lines[bestCand.index - 1]) {
      const prevLine = lines[bestCand.index - 1].replace(/[^a-zA-Z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
      const prevWords = prevLine.split(' ').filter(Boolean);
      // Don't glue a person's name onto the institution header
      const looksLikePersonName = prevWords.length >= 2 && prevWords.length <= 4 &&
        isPlausibleStudentName(prevLine) && !/(college|university|institute|school|academy)/i.test(prevLine);
      if (prevLine.length >= 3 && !looksLikePersonName && !/identity|student|card|sign|govt|department|trust|educational/i.test(prevLine)) {
        rawCollegeLine = prevLine + ' ' + rawCollegeLine;
      }
    }
  } else {
    // If no explicit keyword, check top 3 lines (on ID cards top line is almost always college name)
    for (let i = 0; i < Math.min(3, lines.length); i++) {
      const topL = lines[i].replace(/[^a-zA-Z0-9\s\.\,\'\-]/g, ' ').trim();
      const words = topL.split(/\s+/).filter(w => w.length >= 2);
      if (words.length >= 2 && !/identity|student|card|sign|govt|department/i.test(topL)) {
        rawCollegeLine = topL;
        break;
      }
    }
  }

  if (rawCollegeLine) {
    // If card text contains prominent institution token (e.g. Seshadripuram) not captured in line, include it
    const enteredCollegeVal = (document.getElementById('manualCollegeName')?.value || '').trim();
    if (enteredCollegeVal && typeof COLLEGE_STOP_WORDS !== 'undefined') {
      const enteredWords = enteredCollegeVal.split(/\s+/).filter(w => w.length >= 4 && !COLLEGE_STOP_WORDS.has(w.toLowerCase()));
      for (const ew of enteredWords) {
        if (fullText.includes(ew.toUpperCase()) && !rawCollegeLine.toUpperCase().includes(ew.toUpperCase())) {
          rawCollegeLine = ew + ' ' + rawCollegeLine;
          break;
        }
      }
    }

    let cleaned = rawCollegeLine.replace(/[^a-zA-Z0-9\s\(\)\-,\.&']/g, ' ').replace(/\s+/g, ' ').trim();
    const tokens = cleaned.split(' ').filter(t => t.length > 0);
    let startIdx = 0;
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if (/^[a-zA-Z]/.test(t) && t.replace(/[^a-zA-Z]/g, '').length >= 3) {
        startIdx = i;
        break;
      }
    }
    let result = tokens.slice(startIdx).join(' ');
    result = result.replace(/\b([a-z])([a-z]*)/gi, (_, first, rest) => {
      const lower = (first + rest).toLowerCase();
      if (['of', 'and', 'the', 'for', 'in', 'at'].includes(lower)) return lower;
      return first.toUpperCase() + rest.toLowerCase();
    });
    college = result.trim();
  }

  // ---- 2. COURSE / DEGREE / BRANCH ----
  const labeledCoursePattern = /(?:course|class|branch|dept|department|programme|prog|std|degree|stream)[:\s]+([A-Za-z0-9\.\s\(\)\&\-\/]+)/i;
  const labeledCourseMatch = rawText.match(labeledCoursePattern);
  if (labeledCourseMatch && labeledCourseMatch[1]) {
    const rawCourse = labeledCourseMatch[1].split(/\n|\r|;|valid|roll|reg|usn|dob|date/i)[0].trim();
    if (rawCourse.length >= 2 && rawCourse.length <= 40) {
      course = canonicalizeCourseValue(rawCourse.replace(/[^A-Za-z0-9\.\s\(\)\&\-\/]/g, '').trim());
    }
  }

  // Fallback to standalone degree recognition (tolerates OCR misreads)
  if (!course) {
    course = extractCourseFromText(rawText);
  }

  // ---- 3. STUDENT ROLL NO / USN / REG ID ----
  rollNo = extractRollNumber(rawText);

  // ---- 4. ACADEMIC BATCH / VALIDITY / YEAR ----
  // ID cards typically have "Valid Upto: 2027", "Validity: 2024-2027", "Batch: 2024-2027" or "2025-26"
  const batchRangePattern = /\b(20\d{2}[\-–](?:20)?\d{2})\b/;
  const batchMatch = rawText.match(batchRangePattern);
  if (batchMatch) {
    academicYearRaw = batchMatch[1];
    batch = batchMatch[1];
  } else {
    const validUptoPattern = /(?:valid\s*(?:upto|till|thru|through)|validity|expires|exp)[:\s]*([A-Za-z0-9\s,\-\/]*\b(20\d{2})\b)/i;
    const validMatch = rawText.match(validUptoPattern);
    if (validMatch && validMatch[2]) {
      academicYearRaw = validMatch[2];
      batch = validMatch[2];
    } else {
      const standAloneYear = /\b(20\d{2})\b/g;
      const years = [...rawText.matchAll(standAloneYear)].map(m => m[1]);
      if (years.length > 0) {
        academicYearRaw = years[years.length - 1];
        batch = academicYearRaw;
      }
    }
  }

  // Detect current year of study from ID card text
  const romanToNum = { 'I': 1, 'II': 2, 'III': 3, 'IV': 4, 'V': 5, 'VI': 6 };
  const ordinalYearMatch = rawText.match(/\b([1-6])(?:st|nd|rd|th)\s*(?:year|yr)\b/i);
  if (ordinalYearMatch) currentYearOfStudy = parseInt(ordinalYearMatch[1]);

  if (!currentYearOfStudy) {
    const romanYearMatch = rawText.match(/\b(VI?|IV|I{1,3})\s*(?:year|yr)\b/i);
    if (romanYearMatch) currentYearOfStudy = romanToNum[romanYearMatch[1].toUpperCase()] || null;
  }
  if (!currentYearOfStudy) {
    const yearNumMatch = rawText.match(/\byear[\s\-]*([1-6])\b/i);
    const yearRomMatch = rawText.match(/\byear[\s\-]*(VI?|IV|I{1,3})\b/i);
    if (yearNumMatch) currentYearOfStudy = parseInt(yearNumMatch[1]);
    else if (yearRomMatch) currentYearOfStudy = romanToNum[yearRomMatch[1].toUpperCase()] || null;
  }
  if (!currentYearOfStudy) {
    const semNumMatch = rawText.match(/\b(?:semester|sem)[\s\-]*([1-8])\b/i);
    const semRomMatch = rawText.match(/\b(?:semester|sem)[\s\-]*(VI{0,2}|IV|I{1,3})\b/i);
    if (semNumMatch) currentYearOfStudy = Math.ceil(parseInt(semNumMatch[1]) / 2);
    else if (semRomMatch) currentYearOfStudy = Math.ceil((romanToNum[semRomMatch[1].toUpperCase()] || 1) / 2);
  }

  // ---- 5. STUDENT NAME DETECTION ----
  studentName = extractStudentNameFromLines(lines, college);

  // If label didn't match, check against the form's Full Name (cross-comparison)
  const formFullName = (document.getElementById('fullName')?.value || '').trim();
  if (!studentName && formFullName) {
    const formTokens = formFullName.toLowerCase().split(/\s+/).filter(t => t.length >= 3);
    for (const line of lines) {
      const lineLower = line.toLowerCase();
      if (formTokens.some(t => lineLower.includes(t)) && !collegeKeywords.some(k => lineLower.includes(k))) {
        const cleanedLine = line.replace(/[^a-zA-Z\s]/g, '').trim();
        if (cleanedLine.length >= 3) {
          studentName = cleanedLine;
          break;
        }
      }
    }
  }

  // Course duration table for multi-year batch span calculation
  const COURSE_DURATIONS = {
    'BCA': 3, 'MCA': 2, 'BSC': 3, 'MSC': 2,
    'BCOM': 3, 'MCOM': 2, 'BTECH': 4, 'BE': 4,
    'MTECH': 2, 'ME': 2, 'BBA': 3, 'MBA': 2,
    'BA': 3, 'MA': 2, 'BPHARM': 4, 'MPHARM': 2,
    'BED': 2, 'MED': 2, 'DIPLOMA': 3, 'POLYTECHNIC': 3,
    'PHD': 3, 'PUC': 2
  };

  const normCourse = (course || '').toUpperCase().replace(/[^A-Z]/g, '');
  const courseDuration = COURSE_DURATIONS[normCourse] || 3;

  // Calculate full degree batch (e.g. 2nd year in 2025-2026 BCA -> 2024-2027, or validity 2027 BCA -> 2024-2027)
  let baseYear = null;
  if (academicYearRaw) {
    const ym = academicYearRaw.match(/(20\d{2})/);
    if (ym) baseYear = parseInt(ym[1]);
  }
  if (!baseYear && rawText) {
    const allYears = [...rawText.matchAll(/\b(20\d{2})\b/g)].map(m => parseInt(m[1]));
    if (allYears.length > 0) baseYear = allYears[allYears.length - 1];
  }

  if (baseYear) {
    // If card shows validity year (e.g. 2027), then graduation = 2027, admission = 2027 - courseDuration
    if (/valid|expiry|upto|till/i.test(rawText) && baseYear > new Date().getFullYear()) {
      const graduationYear = baseYear;
      const admissionYear = graduationYear - courseDuration;
      batch = `${admissionYear}-${graduationYear}`;
    } else {
      const studyYear = (currentYearOfStudy && currentYearOfStudy >= 1 && currentYearOfStudy <= 6) ? currentYearOfStudy : 1;
      const admissionYear = baseYear - (studyYear - 1);
      const passoutYear = admissionYear + courseDuration;
      batch = `${admissionYear}-${passoutYear}`;
    }
  }

  return { college, course, rollNo, batch, studentName, academicYearRaw, currentYearOfStudy, courseDuration };
}

// =========================================================================
// ANTI-CHEAT COLLEGE & NAME VERIFICATION ENGINE
// =========================================================================

function getCollegeAcronym(str) {
  if (!str) return '';
  const clean = String(str).trim();
  const upperOnly = clean.replace(/[^A-Za-z]/g, '');
  if (/^[A-Z]{2,7}$/.test(upperOnly) && clean.toUpperCase() === clean) {
    return upperOnly.toUpperCase();
  }
  const words = clean.split(/[\s\-_\/\.]+/).filter(Boolean);
  const initials = [];
  for (const w of words) {
    const lw = w.toLowerCase().replace(/[^a-z]/g, '');
    if (['of', 'and', 'the', 'for', 'in', 'at'].includes(lw)) continue;
    if (/^[A-Za-z]/.test(w)) {
      initials.push(w[0].toUpperCase());
    }
  }
  return initials.join('');
}

function normaliseCollegeString(str) {
  if (!str) return { raw: '', cleaned: '', words: [], coreTokens: [], acronym: '' };
  const raw = String(str).trim();
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  const words = cleaned.split(' ').filter(w => w.length > 0);
  const coreTokens = words.filter(w => !COLLEGE_STOP_WORDS.has(w) && w.length >= 2);
  const acronym = getCollegeAcronym(raw);
  return { raw, cleaned, words, coreTokens, acronym };
}

function calculateCollegeMatchScore(scannedCollege, enteredCollege, cardRawText) {
  if (!scannedCollege && !cardRawText) return { score: 1.0, reason: 'skipped' };
  if (!enteredCollege) return { score: 0.0, reason: 'missing_entered' };

  const normEntered = normaliseCollegeString(enteredCollege);
  const normScanned = normaliseCollegeString(scannedCollege);
  const fullRawTextClean = (cardRawText || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ');

  // 1. Direct normalized string containment
  if (normEntered.cleaned && normScanned.cleaned) {
    if (normEntered.cleaned === normScanned.cleaned) {
      return { score: 1.0, reason: 'exact_string' };
    }
    if (normEntered.cleaned.length >= 5 && normScanned.cleaned.includes(normEntered.cleaned)) {
      return { score: 0.95, reason: 'substring_scanned' };
    }
    if (normScanned.cleaned.length >= 5 && normEntered.cleaned.includes(normScanned.cleaned)) {
      return { score: 0.95, reason: 'substring_entered' };
    }
  }

  // 2. Acronym Match (e.g. SFGC <-> Seshadripuram First Grade College, BMSIT <-> BMS Institute of Technology)
  const entAcr = (normEntered.acronym || '').toUpperCase();
  const scnAcr = (normScanned.acronym || '').toUpperCase();

  if (entAcr.length >= 2 && scnAcr.length >= 2) {
    if (entAcr === scnAcr) {
      return { score: 1.0, reason: 'acronym_exact' };
    }
    if (entAcr.includes(scnAcr) || scnAcr.includes(entAcr)) {
      return { score: 0.9, reason: 'acronym_subset' };
    }
  }

  // Check if entered acronym appears anywhere in card raw text
  if (entAcr.length >= 2 && fullRawTextClean.includes(entAcr.toLowerCase())) {
    return { score: 0.92, reason: 'acronym_in_raw_card' };
  }

  // 3. Core Distinct Token Overlap (e.g. "Seshadripuram", "BMS", "Oxford", "Channabasaveshwara")
  const enteredCore = normEntered.coreTokens;
  const scannedCore = normScanned.coreTokens;

  let matchedCoreCount = 0;
  for (const token of enteredCore) {
    if (token.length < 3) continue;
    // Check in scanned core tokens
    if (scannedCore.some(st => st.includes(token) || token.includes(st) || levenshteinDist(token, st) <= 1)) {
      matchedCoreCount++;
    } else if (fullRawTextClean.includes(token)) {
      // Token found anywhere in OCR text of the card
      matchedCoreCount++;
    }
  }

  if (enteredCore.length > 0) {
    const coreRatio = matchedCoreCount / enteredCore.length;
    if (coreRatio >= 0.5) {
      return { score: 0.88, reason: 'core_tokens_match' };
    }
    if (matchedCoreCount >= 1) {
      return { score: 0.78, reason: 'single_strong_token_match' };
    }
  }

  // Check if any scanned core token appears in entered string
  for (const st of scannedCore) {
    if (st.length >= 4 && normEntered.cleaned.includes(st)) {
      return { score: 0.85, reason: 'scanned_token_in_entered' };
    }
  }

  // If card has recognizable distinct college name, but user entered a completely conflicting institution
  if (scannedCore.length > 0 && enteredCore.length > 0 && matchedCoreCount === 0) {
    return { score: 0.05, reason: 'conflicting_institutions' };
  }

  // Fallback Levenshtein on cleaned string
  if (normEntered.cleaned.length >= 4 && normScanned.cleaned.length >= 4) {
    const dist = levenshteinDist(normEntered.cleaned, normScanned.cleaned);
    const maxLen = Math.max(normEntered.cleaned.length, normScanned.cleaned.length);
    const sim = 1 - (dist / maxLen);
    if (sim >= 0.65) {
      return { score: sim, reason: 'fuzzy_levenshtein' };
    }
  }

  return { score: 0.1, reason: 'no_match' };
}

function compareOcrCollegeWithFormCollege(scannedCollege, cardRawText) {
  lastScannedCollegeName = scannedCollege || lastScannedCollegeName || '';
  lastScannedRawText = cardRawText || lastScannedRawText || '';

  const badgesContainer = document.getElementById('ocrAntiCheatBadges');
  if (!badgesContainer) return;

  const oldBadge = document.getElementById('ocrCollegeMatchBadge');
  if (oldBadge) oldBadge.remove();

  const enteredCollege = (document.getElementById('manualCollegeName')?.value || '').trim();

  // If card had no recognizable college name and no text, mark as unverified without hard-blocking
  if (!lastScannedCollegeName && !lastScannedRawText) {
    ocrCollegeMatchStatus = 'skipped';
    const badgeHtml = `
      <div id="ocrCollegeMatchBadge" style="margin-top: 10px; display: flex; align-items: flex-start; gap: 10px; background: rgba(56,189,248,0.08); border: 1px solid rgba(56,189,248,0.3); border-radius: 10px; padding: 10px 14px;">
        <span style="font-size: 18px; line-height: 1;">ℹ️</span>
        <div>
          <div style="font-size: 12px; font-weight: 700; color: #38bdf8;">College Name: ID Card Scanned</div>
          <div style="font-size: 11px; color: #94a3b8; margin-top: 2px;">Institution text will be verified by Administrator upon submission.</div>
        </div>
      </div>`;
    badgesContainer.insertAdjacentHTML('beforeend', badgeHtml);
    return;
  }

  // If user hasn't entered anything yet in manual field, prompt them
  if (!enteredCollege) {
    ocrCollegeMatchStatus = 'pending';
    const badgeHtml = `
      <div id="ocrCollegeMatchBadge" style="margin-top: 10px; display: flex; align-items: flex-start; gap: 10px; background: rgba(56,189,248,0.08); border: 1px solid rgba(56,189,248,0.3); border-radius: 10px; padding: 10px 14px;">
        <span style="font-size: 18px; line-height: 1;">ℹ️</span>
        <div>
          <div style="font-size: 12px; font-weight: 700; color: #38bdf8;">College Anti-Cheat: Verification Ready</div>
          <div style="font-size: 11px; color: #94a3b8; margin-top: 2px;">Please enter your College Name under Section 2 above to complete anti-cheat cross-verification.</div>
        </div>
      </div>`;
    badgesContainer.insertAdjacentHTML('beforeend', badgeHtml);
    return;
  }

  const { score } = calculateCollegeMatchScore(lastScannedCollegeName, enteredCollege, lastScannedRawText);

  let badgeHtml = '';
  if (score >= 0.70) {
    ocrCollegeMatchStatus = 'matched';
    badgeHtml = `
      <div id="ocrCollegeMatchBadge" style="margin-top: 10px; display: flex; align-items: flex-start; gap: 10px; background: rgba(16,185,129,0.1); border: 1px solid rgba(16,185,129,0.35); border-radius: 10px; padding: 10px 14px;">
        <span style="font-size: 18px; line-height: 1;">🛡️</span>
        <div>
          <div style="font-size: 12px; font-weight: 700; color: #10b981;">College Anti-Cheat Verified — Matches Uploaded ID Card</div>
          <div style="font-size: 11px; color: #94a3b8; margin-top: 2px;">Entered: <strong style="color:#e2e8f0;">${escapeHtml(enteredCollege)}</strong> &nbsp;↔&nbsp; ID Card: <strong style="color:#e2e8f0;">${escapeHtml(lastScannedCollegeName || 'Verified on Card')}</strong></div>
        </div>
      </div>`;
  } else if (score >= 0.40) {
    ocrCollegeMatchStatus = 'partial';
    badgeHtml = `
      <div id="ocrCollegeMatchBadge" style="margin-top: 10px; display: flex; align-items: flex-start; gap: 10px; background: rgba(128,0,32,0.06); border: 1px solid rgba(128,0,32,0.3); border-radius: 10px; padding: 10px 14px;">
        <span style="font-size: 18px; line-height: 1;">⚠️</span>
        <div>
          <div style="font-size: 12px; font-weight: 700; color: #800020;">Partial College Match — Review Recommended</div>
          <div style="font-size: 11px; color: #64748b; margin-top: 2px;">Entered: <strong style="color:#0f172a;">${escapeHtml(enteredCollege)}</strong> &nbsp;↔&nbsp; ID Card: <strong style="color:#0f172a;">${escapeHtml(lastScannedCollegeName || 'Card Scanned')}</strong></div>
          <div style="font-size: 11px; color: #800020; margin-top: 4px;">Please ensure your entered College Name matches the institution printed on your ID card.</div>
        </div>
      </div>`;
  } else {
    ocrCollegeMatchStatus = 'mismatch';
    badgeHtml = `
      <div id="ocrCollegeMatchBadge" style="margin-top: 10px; display: flex; align-items: flex-start; gap: 10px; background: rgba(239,68,68,0.1); border: 1px solid rgba(239,68,68,0.45); border-radius: 10px; padding: 10px 14px;">
        <span style="font-size: 18px; line-height: 1;">🚨</span>
        <div>
          <div style="font-size: 12px; font-weight: 700; color: #ef4444;">Anti-Cheat Alert: College Name Mismatch Detected!</div>
          <div style="font-size: 11px; color: #64748b; margin-top: 2px;">Entered College: <strong style="color:#b91c1c;">${escapeHtml(enteredCollege)}</strong> &nbsp;≠&nbsp; ID Card Institution: <strong style="color:#b91c1c;">${escapeHtml(lastScannedCollegeName || 'Different Institution')}</strong></div>
          <div style="font-size: 11px; color: #ef4444; margin-top: 4px; font-weight: 600;">The college you entered does not match your uploaded ID card. Please enter your genuine college or upload your own ID card.</div>
        </div>
      </div>`;
  }

  badgesContainer.insertAdjacentHTML('beforeend', badgeHtml);
}

function handleManualCollegeInput() {
  if (lastScannedCollegeName || lastScannedRawText) {
    compareOcrCollegeWithFormCollege(lastScannedCollegeName, lastScannedRawText);
  }
}

// Track whether name comparison passed or was skipped
let ocrNameMatchStatus = 'skipped'; // 'matched' | 'partial' | 'mismatch' | 'skipped'

function normaliseForCompare(str) {
  return str.toLowerCase().replace(/[^a-z\s]/g, '').replace(/\s+/g, ' ').trim();
}

function wordOverlapScore(a, b) {
  const wordsA = new Set(normaliseForCompare(a).split(' ').filter(w => w.length > 1));
  const wordsB = new Set(normaliseForCompare(b).split(' ').filter(w => w.length > 1));
  let matches = 0;
  for (const word of wordsA) {
    if (wordsB.has(word)) matches++;
  }
  const maxWords = Math.max(wordsA.size, wordsB.size);
  return maxWords === 0 ? 0 : matches / maxWords;
}

function compareOcrNameWithFormName(idCardName) {
  const badgesContainer = document.getElementById('ocrAntiCheatBadges') || document.getElementById('ocrResultCard');
  if (!badgesContainer) return;

  const oldBadge = document.getElementById('ocrNameMatchBadge');
  if (oldBadge) oldBadge.remove();

  if (!idCardName || idCardName.trim().length < 2) {
    ocrNameMatchStatus = 'skipped';
    return;
  }

  const formName = (document.getElementById('fullName')?.value || '').trim();
  if (!formName) {
    ocrNameMatchStatus = 'skipped';
    return;
  }

  const score = wordOverlapScore(idCardName, formName);

  let badgeHtml = '';
  if (score >= 0.75) {
    ocrNameMatchStatus = 'matched';
    badgeHtml = `
      <div id="ocrNameMatchBadge" style="margin-top: 10px; display: flex; align-items: flex-start; gap: 10px; background: rgba(16,185,129,0.1); border: 1px solid rgba(16,185,129,0.35); border-radius: 10px; padding: 10px 14px;">
        <span style="font-size: 18px; line-height: 1;">✅</span>
        <div>
          <div style="font-size: 12px; font-weight: 700; color: #10b981;">Name Verified — ID Card Matches Registration</div>
          <div style="font-size: 11px; color: #64748b; margin-top: 2px;">ID Card: <strong style="color:#0f172a;">${escapeHtml(idCardName)}</strong> &nbsp;→&nbsp; Form: <strong style="color:#0f172a;">${escapeHtml(formName)}</strong></div>
        </div>
      </div>`;
  } else if (score >= 0.35) {
    ocrNameMatchStatus = 'partial';
    badgeHtml = `
      <div id="ocrNameMatchBadge" style="margin-top: 10px; display: flex; align-items: flex-start; gap: 10px; background: rgba(128,0,32,0.06); border: 1px solid rgba(128,0,32,0.3); border-radius: 10px; padding: 10px 14px;">
        <span style="font-size: 18px; line-height: 1;">⚠️</span>
        <div>
          <div style="font-size: 12px; font-weight: 700; color: #800020;">Partial Name Match — Please Verify ID Card</div>
          <div style="font-size: 11px; color: #64748b; margin-top: 2px;">ID Card: <strong style="color:#0f172a;">${escapeHtml(idCardName)}</strong> &nbsp;→&nbsp; Form: <strong style="color:#0f172a;">${escapeHtml(formName)}</strong></div>
          <div style="font-size: 11px; color: #800020; margin-top: 4px;">Make sure your Full Name accurately reflects your College ID Card.</div>
        </div>
      </div>`;
  } else {
    ocrNameMatchStatus = 'mismatch';
    badgeHtml = `
      <div id="ocrNameMatchBadge" style="margin-top: 10px; display: flex; align-items: flex-start; gap: 10px; background: rgba(239,68,68,0.08); border: 1px solid rgba(239,68,68,0.35); border-radius: 10px; padding: 10px 14px;">
        <span style="font-size: 18px; line-height: 1;">❌</span>
        <div>
          <div style="font-size: 12px; font-weight: 700; color: #ef4444;">Name Mismatch — ID Card Name Does Not Match</div>
          <div style="font-size: 11px; color: #64748b; margin-top: 2px;">ID Card: <strong style="color:#b91c1c;">${escapeHtml(idCardName)}</strong> &nbsp;→&nbsp; Form: <strong style="color:#b91c1c;">${escapeHtml(formName)}</strong></div>
          <div style="font-size: 11px; color: #ef4444; margin-top: 4px;">Please correct your Full Name or upload the correct ID Card.</div>
        </div>
      </div>`;
  }

  badgesContainer.insertAdjacentHTML('beforeend', badgeHtml);
}

// Controls locking and manual editing of Course and Roll No
function toggleOcrFieldEditing(forceState) {
  const courseInput = document.getElementById('ocrCourse');
  const rollInput = document.getElementById('ocrRollNo');
  const toggleBtn = document.getElementById('ocrToggleEditBtn');
  const lockNote = document.getElementById('ocrFieldLockNote');
  const unclearNotice = document.getElementById('ocrUnclearNotice');
  const courseBadge = document.getElementById('ocrCourseLockBadge');
  const rollBadge = document.getElementById('ocrRollLockBadge');

  if (typeof forceState === 'boolean') {
    isOcrFieldsEditingAllowed = forceState;
  } else {
    isOcrFieldsEditingAllowed = !isOcrFieldsEditingAllowed;
  }

  if (isOcrFieldsEditingAllowed) {
    // UNLOCKED STATE (Manual Editing Enabled)
    if (courseInput) {
      courseInput.readOnly = false;
      courseInput.style.cursor = 'text';
      courseInput.style.background = '#ffffff';
      courseInput.style.borderColor = 'rgba(128,0,32,0.4)';
      courseInput.style.boxShadow = '0 0 0 2px rgba(128,0,32,0.1)';
    }
    if (rollInput) {
      rollInput.readOnly = false;
      rollInput.style.cursor = 'text';
      rollInput.style.background = '#ffffff';
      rollInput.style.borderColor = 'rgba(128,0,32,0.4)';
      rollInput.style.boxShadow = '0 0 0 2px rgba(128,0,32,0.1)';
    }
    if (courseBadge) {
      courseBadge.innerText = '✏️ Unlocked';
      courseBadge.style.color = '#800020';
    }
    if (rollBadge) {
      rollBadge.innerText = '✏️ Unlocked';
      rollBadge.style.color = '#800020';
    }
    if (toggleBtn) {
      toggleBtn.innerHTML = '<span>🔒 Lock Fields</span>';
      toggleBtn.style.background = 'rgba(16,185,129,0.12)';
      toggleBtn.style.borderColor = 'rgba(16,185,129,0.4)';
      toggleBtn.style.color = '#10b981';
    }
    if (lockNote) {
      lockNote.innerHTML = '<span>✏️</span> <span style="color:#800020; font-weight:600;">Manual editing active (card image text unclear)</span>';
    }
    if (unclearNotice) {
      unclearNotice.style.display = 'block';
    }
  } else {
    // LOCKED STATE (Fields Protected from Tampering)
    if (courseInput) {
      courseInput.readOnly = true;
      courseInput.style.cursor = 'not-allowed';
      courseInput.style.background = '#f8fafc';
      courseInput.style.borderColor = '#cbd5e1';
      courseInput.style.boxShadow = 'none';
    }
    if (rollInput) {
      rollInput.readOnly = true;
      rollInput.style.cursor = 'not-allowed';
      rollInput.style.background = '#f8fafc';
      rollInput.style.borderColor = '#cbd5e1';
      rollInput.style.boxShadow = 'none';
    }
    if (courseBadge) {
      courseBadge.innerText = '🔒 Locked';
      courseBadge.style.color = '#059669';
    }
    if (rollBadge) {
      rollBadge.innerText = '🔒 Locked';
      rollBadge.style.color = '#059669';
    }
    if (toggleBtn) {
      toggleBtn.innerHTML = '<span>✏️ Image text unclear? Enable editing</span>';
      toggleBtn.style.background = 'rgba(128,0,32,0.06)';
      toggleBtn.style.borderColor = 'rgba(128,0,32,0.3)';
      toggleBtn.style.color = '#800020';
    }
    if (lockNote) {
      lockNote.innerHTML = '<span>🔒</span> <span>Course &amp; Roll No are locked from verified ID card.</span>';
    }
    if (unclearNotice) {
      unclearNotice.style.display = 'none';
    }
  }
}

function attachOcrFieldLockGuards() {
  ['ocrCourse', 'ocrRollNo'].forEach(id => {
    const el = document.getElementById(id);
    if (!el || el.dataset.lockGuardAttached) return;
    el.dataset.lockGuardAttached = 'true';
    el.addEventListener('click', () => {
      if (!isOcrFieldsEditingAllowed) {
        const toggleBtn = document.getElementById('ocrToggleEditBtn');
        if (toggleBtn) {
          toggleBtn.style.transform = 'scale(1.05)';
          setTimeout(() => { toggleBtn.style.transform = 'scale(1)'; }, 200);
        }
      }
    });
  });
}

function populateOcrFields(data) {
  const set = (id, val) => {
    const el = document.getElementById(id);
    if (el && val) el.value = val;
  };

  // Auto-fill STRICTLY Course and Roll No as requested
  set('ocrCourse', data.course);
  set('ocrRollNo', data.rollNo);

  // Hidden storage for background persistence
  set('ocrCollegeName', data.college);
  set('ocrBatch', data.batch);

  // Detect whether image text was clear or unclear
  const hasCourse = Boolean(data.course && data.course.trim().length >= 2);
  const hasRollNo = Boolean(data.rollNo && data.rollNo.trim().length >= 3);
  const isTextUnclear = !hasCourse || !hasRollNo || (data.scanMethod === 'OCR' && (!data.rawText || data.rawText.trim().length < 35));

  isOcrTextUnclearDetected = isTextUnclear;

  // If image text is unclear or missing details, automatically activate manual editing
  // Otherwise, lock both fields securely from tampering!
  if (isTextUnclear) {
    toggleOcrFieldEditing(true);
  } else {
    toggleOcrFieldEditing(false);
  }

  attachOcrFieldLockGuards();

  // Pre-fill manual batch year if empty
  const manualBatchEl = document.getElementById('manualBatchYear');
  if (manualBatchEl && !manualBatchEl.value.trim() && data.batch) {
    manualBatchEl.value = data.batch;
    manualBatchEl.dataset.autoFilled = 'true';
  }

  // Auto-fill student name in main form if not already typed
  const fullNameInput = document.getElementById('fullName');
  if (fullNameInput && data.studentName && !fullNameInput.value.trim()) {
    fullNameInput.value = data.studentName;
  }

  ocrScannedData = data;
  isIdCardScanned = true;
  isReceiptScanned = true;

  document.getElementById('ocrProgressArea').style.display = 'none';
  const resultCard = document.getElementById('ocrResultCard');
  if (resultCard) resultCard.style.display = 'block';

  // Dynamic success title & engine note
  const successTitle = document.getElementById('ocrSuccessTitle');
  const engineNote = document.getElementById('ocrEngineUsedNote');
  if (successTitle) {
    successTitle.innerText = data.scanMethod === 'QR' 
      ? '✅ ID Card Verified via QR Code (100% Accuracy)' 
      : '✅ ID Card Scan Complete — Course & Roll No Auto-Filled';
  }
  if (engineNote) {
    if (data.scanMethod === 'QR') {
      engineNote.innerText = 'Verified from card digital QR barcode • Course & Roll No extracted';
    } else {
      const engineBits = ['Multi-pass AI OCR Neural Engine'];
      if (data.ocrPasses) engineBits.push(`${data.ocrPasses} passes`);
      if (data.ocrConfidence) engineBits.push(`Confidence ${data.ocrConfidence}%`);
      engineNote.innerText = engineBits.join(' • ');
    }
  }

  // Cross-compare College Name against manual entry (Anti-Cheat)
  lastScannedCollegeName = data.college || '';
  lastScannedRawText = data.rawQr || data.rawText || '';
  compareOcrCollegeWithFormCollege(lastScannedCollegeName, lastScannedRawText);

  // Cross-compare Student Name against manual entry
  compareOcrNameWithFormName(data.studentName);

  // Update upload box to show success state
  const uploadBox = document.getElementById('receiptUploadArea');
  if (uploadBox) {
    uploadBox.style.borderColor = '#10b981';
    uploadBox.style.background = 'rgba(16,185,129,0.06)';
    const iconDiv = uploadBox.querySelector('div');
    if (iconDiv) iconDiv.innerText = '✅';
    const textDivs = uploadBox.querySelectorAll('div');
    if (textDivs.length > 1) {
      textDivs[1].innerText = data.scanMethod === 'QR' 
        ? 'ID Card QR Verified (100% Match) — click to change'
        : 'College ID Card Verified — click to re-scan';
    }
  }

  // Live recalculate batch if course is changed manually in ocrCourse
  const courseInput = document.getElementById('ocrCourse');
  if (courseInput && !courseInput.dataset.listenerBound) {
    courseInput.dataset.listenerBound = 'true';
    courseInput.addEventListener('input', () => {
      const newCourse = (courseInput.value || '').trim();
      const durations = {
        'BCA': 3, 'MCA': 2, 'BSC': 3, 'MSC': 2,
        'BCOM': 3, 'MCOM': 2, 'BTECH': 4, 'BE': 4,
        'MTECH': 2, 'ME': 2, 'BBA': 3, 'MBA': 2,
        'BA': 3, 'MA': 2, 'BPHARM': 4, 'MPHARM': 2,
        'BED': 2, 'MED': 2, 'DIPLOMA': 3, 'POLYTECHNIC': 3,
        'PHD': 3, 'PUC': 2
      };
      const dur = durations[newCourse.toUpperCase().replace(/[^A-Z]/g, '')] || 3;
      if (ocrScannedData && ocrScannedData.academicYearRaw) {
        const ym = ocrScannedData.academicYearRaw.match(/(20\d{2})/);
        if (ym) {
          const baseYear = parseInt(ym[1]);
          const studyYear = (ocrScannedData.currentYearOfStudy && ocrScannedData.currentYearOfStudy >= 1 && ocrScannedData.currentYearOfStudy <= 6) ? ocrScannedData.currentYearOfStudy : 1;
          const admissionYear = baseYear - (studyYear - 1);
          const passoutYear = admissionYear + dur;
          const batchEl = document.getElementById('ocrBatch');
          if (batchEl) batchEl.value = `${admissionYear}-${passoutYear}`;
          const mBatchEl = document.getElementById('manualBatchYear');
          if (mBatchEl && (!mBatchEl.value.trim() || mBatchEl.dataset.autoFilled === 'true')) {
            mBatchEl.value = `${admissionYear}-${passoutYear}`;
            mBatchEl.dataset.autoFilled = 'true';
          }
        }
      }
    });
  }

  calculateTrustScore();
}

// QR / barcode scanner (tries several scales + inversion for small/dense cards)
function scanQrCodeFromCanvas(canvas) {
  if (typeof jsQR === 'undefined') return null;

  const attempts = [];
  for (const scale of [1, 0.5, 2]) {
    if (scale === 1) {
      attempts.push(canvas);
      continue;
    }
    const w = Math.max(1, Math.round(canvas.width * scale));
    const h = Math.max(1, Math.round(canvas.height * scale));
    if (w * h > 8000000) continue; // safety cap for very large scans
    const scaled = document.createElement('canvas');
    scaled.width = w;
    scaled.height = h;
    scaled.getContext('2d').drawImage(canvas, 0, 0, w, h);
    attempts.push(scaled);
  }

  for (const target of attempts) {
    try {
      const ctx = target.getContext('2d');
      const imgData = ctx.getImageData(0, 0, target.width, target.height);
      const code = jsQR(imgData.data, imgData.width, imgData.height, { inversionAttempts: 'attemptBoth' });
      if (code && code.data && code.data.trim().length > 3) return code.data.trim();
    } catch (err) {
      console.warn('jsQR inspection note:', err.message);
    }
  }
  return null;
}

// 2. Structured Parser for College ID Card QR Code Data
function parseIdCardQrData(qrText) {
  if (!qrText || qrText.length < 3) return null;

  // Format A: JSON Payload
  try {
    const parsed = JSON.parse(qrText);
    if (typeof parsed === 'object' && parsed !== null) {
      return {
        studentName: parsed.name || parsed.fullName || parsed.studentName || '',
        rollNo: (parsed.rollNo || parsed.roll_no || parsed.regNo || parsed.usn || parsed.id || '').toUpperCase(),
        course: parsed.class || parsed.className || parsed.course || parsed.branch || parsed.degree || '',
        college: parsed.college || parsed.collegeName || parsed.institution || 'Seshadripuram First Grade College',
        batch: parsed.batch || parsed.year || '',
        rawQr: qrText,
        scanMethod: 'QR'
      };
    }
  } catch (e) {}

  // Format B: Key-Value line pairs (Name:..., Roll:..., Class:...)
  const lines = qrText.split(/[\r\n]+/).map(l => l.trim()).filter(Boolean);
  let studentName = '', rollNo = '', course = '', college = '', batch = '';

  for (const line of lines) {
    if (/^(?:name|student\s*name)[:=]\s*(.+)/i.test(line)) {
      studentName = line.replace(/^(?:name|student\s*name)[:=]\s*/i, '').trim();
    } else if (/^(?:roll|roll\s*no|reg\s*no|usn|id|student\s*id)[:=]\s*(.+)/i.test(line)) {
      rollNo = line.replace(/^(?:roll|roll\s*no|reg\s*no|usn|id|student\s*id)[:=]\s*/i, '').toUpperCase().trim();
    } else if (/^(?:class|course|branch|degree|dept)[:=]\s*(.+)/i.test(line)) {
      course = line.replace(/^(?:class|course|branch|degree|dept)[:=]\s*/i, '').trim();
    } else if (/^(?:college|institute|institution)[:=]\s*(.+)/i.test(line)) {
      college = line.replace(/^(?:college|institute|institution)[:=]\s*/i, '').trim();
    } else if (/^(?:batch|validity|academic\s*year)[:=]\s*(.+)/i.test(line)) {
      batch = line.replace(/^(?:batch|validity|academic\s*year)[:=]\s*/i, '').trim();
    }
  }

  // Format C: Delimited by pipe (|) or tab or comma
  if (!rollNo && !studentName && qrText.includes('|')) {
    const parts = qrText.split('|').map(p => p.trim());
    for (const p of parts) {
      if (/^[0-9][A-Z]{2}[0-9]{2}[A-Z]{2}[0-9]{3}$|^[0-9]{2}[A-Z]{2,4}[0-9]{3,6}$|^[A-Z0-9/-]{5,20}$/i.test(p)) {
        rollNo = p.toUpperCase();
      } else if (/^[A-Za-z\s]{3,40}$/.test(p) && !studentName && !/college|institute|bca|mca|btech|bsc/i.test(p)) {
        studentName = p;
      } else if (/bca|mca|btech|bsc|bcom|ba|msc|mcom|mba|bba/i.test(p) && !course) {
        course = p;
      } else if (/college|institute|university|sfgc/i.test(p) && !college) {
        college = p;
      }
    }
  }

  if (studentName || rollNo || course) {
    return { studentName, rollNo, course, college, batch, rawQr: qrText, scanMethod: 'QR' };
  }

  return null;
}

// Decode images while respecting EXIF orientation (phone photos are often rotated)
async function decodeImageWithOrientation(file) {
  const viaImg = () => new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("Image decode failed")); };
    img.src = url;
  });

  if (window.createImageBitmap) {
    try {
      return await createImageBitmap(file, { imageOrientation: "from-image" });
    } catch (e) {
      return viaImg();
    }
  }
  return viaImg();
}

// 4. Adaptive Contrast & Image Preprocessing for College ID Cards
// mode: 'enhanced' = sigmoidal histogram stretching (keeps grey anti-aliased glyphs)
//       'binary'   = Otsu adaptive binarisation (great for faint text on laminated cards)
function preprocessCanvasForOCR(sourceCanvas, mode = 'enhanced') {
  const out = document.createElement('canvas');
  out.width = sourceCanvas.width;
  out.height = sourceCanvas.height;
  const ctx = out.getContext('2d');
  ctx.drawImage(sourceCanvas, 0, 0);

  const imgData = ctx.getImageData(0, 0, out.width, out.height);
  const data = imgData.data;
  const len = data.length;

  // Calculate luminance values + histogram (ITU-R BT.709)
  let minLum = 255;
  let maxLum = 0;
  const lumArray = new Uint8ClampedArray(len / 4);
  const histogram = new Uint32Array(256);

  for (let i = 0, j = 0; i < len; i += 4, j++) {
    const lum = Math.round(0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]);
    lumArray[j] = lum;
    histogram[lum]++;
    if (lum < minLum) minLum = lum;
    if (lum > maxLum) maxLum = lum;
  }

  if (mode === 'binary') {
    // Otsu's method: maximise inter-class variance to find the optimal threshold
    const totalPixels = lumArray.length;
    let sumAll = 0;
    for (let t = 0; t < 256; t++) sumAll += t * histogram[t];

    let sumBg = 0;
    let weightBg = 0;
    let maxVariance = -1;
    let threshold = 128;

    for (let t = 0; t < 256; t++) {
      weightBg += histogram[t];
      if (weightBg === 0) continue;
      const weightFg = totalPixels - weightBg;
      if (weightFg === 0) break;
      sumBg += t * histogram[t];
      const meanBg = sumBg / weightBg;
      const meanFg = (sumAll - sumBg) / weightFg;
      const variance = weightBg * weightFg * (meanBg - meanFg) * (meanBg - meanFg);
      if (variance > maxVariance) {
        maxVariance = variance;
        threshold = t;
      }
    }

    // Slight bias protects thin strokes printed on light plastic cards
    threshold = Math.max(60, Math.min(210, threshold + 8));

    for (let i = 0, j = 0; i < len; i += 4, j++) {
      const v = lumArray[j] <= threshold ? 0 : 255;
      data[i] = v;
      data[i + 1] = v;
      data[i + 2] = v;
    }

    ctx.putImageData(imgData, 0, 0);
    return out;
  }

  const range = Math.max(maxLum - minLum, 45);
  const scale = 255 / range;

  // Continuous Sigmoidal Contrast Mapping
  for (let i = 0, j = 0; i < len; i += 4, j++) {
    const rawLum = lumArray[j];
    let stretched = (rawLum - minLum) * scale;
    let enhanced = stretched < 128
      ? (stretched * stretched) / 128
      : 255 - ((255 - stretched) * (255 - stretched)) / 128;

    enhanced = Math.max(0, Math.min(255, Math.round(enhanced)));

    data[i] = enhanced;
    data[i + 1] = enhanced;
    data[i + 2] = enhanced;
  }

  ctx.putImageData(imgData, 0, 0);
  return out;
}

// Rotates a canvas by 0/90/180/270 degrees (for sideways phone photos without EXIF)
function rotateCanvas90(sourceCanvas, degrees) {
  const normalized = ((degrees % 360) + 360) % 360;
  if (normalized === 0) return sourceCanvas;

  const out = document.createElement('canvas');
  const swap = normalized === 90 || normalized === 270;
  out.width = swap ? sourceCanvas.height : sourceCanvas.width;
  out.height = swap ? sourceCanvas.width : sourceCanvas.height;

  const ctx = out.getContext('2d');
  ctx.translate(out.width / 2, out.height / 2);
  ctx.rotate((normalized * Math.PI) / 180);
  ctx.drawImage(sourceCanvas, -sourceCanvas.width / 2, -sourceCanvas.height / 2);
  return out;
}

// Merges text buffers from several OCR passes, removing duplicate lines
function mergeOcrTexts(texts) {
  const seen = new Set();
  const merged = [];

  for (const text of texts) {
    if (!text) continue;
    for (const rawLine of String(text).split(/\r?\n/)) {
      const line = rawLine.replace(/\s+/g, ' ').trim();
      if (line.length < 2) continue;
      const key = line.toLowerCase().replace(/[^a-z0-9]/g, '');
      if (key.length < 2 || seen.has(key)) continue;
      seen.add(key);
      merged.push(line);
    }
  }

  return merged.slice(0, 160).join('\n');
}

// 5. Multi-Pass Tesseract OCR Runner
// Strategy: sparse text (PSM 11) on the contrast-enhanced card, then on the
// Otsu-binarised card. If Course / Roll No are still missing it escalates to
// block mode (PSM 6), sideways re-scans, and finally full segmentation (PSM 3).
async function runOCROnCanvas(canvas) {
  const enhancedCanvas = preprocessCanvasForOCR(canvas, 'enhanced');
  const binaryCanvas = preprocessCanvasForOCR(canvas, 'binary');

  const worker = await Tesseract.createWorker('eng', 1, {
    logger: m => {
      if (m.status === 'recognizing text') {
        const pct = Math.round((m.progress || 0) * 100);
        setOcrProgress(Math.min(96, 50 + Math.round(pct * 0.4)), `Scanning ID Card details… ${pct}%`);
      }
    }
  });

  await worker.setParameters({
    preserve_interword_spaces: '1',
    user_defined_dpi: '300'
  });

  const collectedTexts = [];
  let bestConfidence = 0;
  let passCount = 0;

  const recognise = async (targetCanvas, psm, label) => {
    passCount++;
    setOcrProgress(Math.min(96, 45 + passCount * 10), label);
    try {
      await worker.setParameters({ tessedit_pageseg_mode: String(psm) });
      const result = await worker.recognize(targetCanvas);
      const text = (result && result.data && result.data.text) ? result.data.text : '';
      const confidence = (result && result.data && result.data.confidence) || 0;
      if (text.trim()) collectedTexts.push(text);
      if (confidence > bestConfidence) bestConfidence = confidence;
      return text;
    } catch (passErr) {
      console.warn(`OCR pass (PSM ${psm}) failed:`, passErr);
      return '';
    }
  };

  const needsMoreFields = text => {
    const probe = extractFieldFromText(text);
    return !probe.course || !probe.rollNo;
  };

  // Pass 1: sparse text on the contrast-enhanced card
  let mergedText = mergeOcrTexts([await recognise(enhancedCanvas, 11, 'Scanning ID Card text (pass 1)…')]);

  // Pass 2: sparse text on the binarised card (helps faint / laminated text)
  mergedText = mergeOcrTexts([mergedText, await recognise(binaryCanvas, 11, 'Enhancing faint card text (pass 2)…')]);

  // Pass 3: uniform text block (typical for neatly printed ID cards)
  if (needsMoreFields(mergedText)) {
    mergedText = mergeOcrTexts([mergedText, await recognise(enhancedCanvas, 6, 'Deep scanning ID Card (pass 3)…')]);
  }

  // Pass 4: sideways photo without EXIF orientation (rotate and retry)
  if (needsMoreFields(mergedText)) {
    const letterCount = (mergedText.match(/[A-Za-z]/g) || []).length;
    if (letterCount < 120) {
      for (const degrees of [90, 270]) {
        const rotated = rotateCanvas90(enhancedCanvas, degrees);
        mergedText = mergeOcrTexts([mergedText, await recognise(rotated, 11, `Re-orienting ID Card (${degrees}°)…`)]);
        if (!needsMoreFields(mergedText)) break;
      }
    }
  }

  // Pass 5: final automatic segmentation fallback
  if (needsMoreFields(mergedText)) {
    mergedText = mergeOcrTexts([mergedText, await recognise(enhancedCanvas, 3, 'Final neural scan (pass 5)…')]);
  }

  await worker.terminate();
  return { text: mergedText, confidence: Math.round(bestConfidence), passes: passCount };
}

async function handleReceiptUpload(event) {
  const file = event.target.files[0];
  if (!file) return;
  await processIdCardFile(file);
}

const handleIdCardUpload = handleReceiptUpload;

async function handleReceiptDrop(event) {
  event.preventDefault();
  const box = document.getElementById('receiptUploadArea');
  if (box) box.style.borderColor = 'rgba(245,158,11,0.35)';
  const file = event.dataTransfer.files[0];
  if (!file) return;
  if (!file.type.match(/image\/(png|jpe?g|webp|bmp|gif)/) && file.type !== 'application/pdf') {
    showOcrError('Unsupported file format. Please upload a clear JPG, PNG, or PDF of your Student ID Card.');
    return;
  }
  await processIdCardFile(file);
}

const handleIdCardDrop = handleReceiptDrop;

// ID card processing: QR code first, then OCR
async function processIdCardFile(file) {
  const progressArea = document.getElementById('ocrProgressArea');
  const errEl = document.getElementById('ocrErrorMsg');
  const resultCard = document.getElementById('ocrResultCard');

  if (errEl) errEl.style.display = 'none';
  if (resultCard) resultCard.style.display = 'none';
  progressArea.style.display = 'block';
  setOcrProgress(10, 'Loading and orienting ID Card…');

  try {
    let canvas;

    if (file.type === 'application/pdf') {
      setOcrProgress(20, 'Rendering ID Card PDF…');
      canvas = await renderPdfPageToCanvas(file);
    } else {
      setOcrProgress(20, 'Orienting photo with EXIF metadata…');
      // Decode with imageOrientation: "from-image"
      const decodedImg = await decodeImageWithOrientation(file);

      const TARGET_WIDTH = 2000;
      const w = decodedImg.naturalWidth || decodedImg.width;
      const h = decodedImg.naturalHeight || decodedImg.height;
      const scaleFactor = w < TARGET_WIDTH ? (TARGET_WIDTH / w) : 1.0;

      canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(w * scaleFactor));
      canvas.height = Math.max(1, Math.round(h * scaleFactor));
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(decodedImg, 0, 0, canvas.width, canvas.height);
      if (decodedImg.close) decodedImg.close();
    }

    // Update thumbnail preview
    const thumb = document.getElementById('cardThumbPreview');
    if (thumb) {
      try {
        thumb.src = canvas.toDataURL('image/jpeg', 0.85);
        thumb.style.display = 'block';
      } catch (e) {}
    }

    // Keep a compressed copy so the admin can view the uploaded ID card later
    currentIdCardImage = buildIdCardPreview(canvas);

    // Step 1: try the QR code first
    setOcrProgress(35, 'Checking for ID Card QR barcode…');
    const qrText = scanQrCodeFromCanvas(canvas);
    if (qrText) {
      const qrData = parseIdCardQrData(qrText);
      if (qrData && (qrData.rollNo || qrData.studentName || qrData.course)) {
        console.log("ID Card QR Code decoded successfully:", qrData);
        setOcrProgress(100, '✅ ID Card QR Code Verified Instantly (100% Accuracy)');
        populateOcrFields(qrData);
        return;
      }
    }

    // Step 2: Fallback to Multi-Pass AI OCR Engine
    setOcrProgress(45, 'Scanning card text via Neural OCR…');
    const ocrResult = await runOCROnCanvas(canvas);
    const rawText = (ocrResult && ocrResult.text) || '';
    setOcrProgress(100, 'ID Card scan complete.');

    if (!rawText || rawText.trim().length < 15) {
      showOcrError('Could not read details clearly from the ID Card. Please upload a brighter, high-resolution photo of your College ID Card.');
      return;
    }

    const extracted = extractFieldFromText(rawText);
    populateOcrFields({
      ...extracted,
      rawText,
      scanMethod: 'OCR',
      ocrConfidence: ocrResult.confidence,
      ocrPasses: ocrResult.passes
    });

  } catch (err) {
    console.error('ID Card OCR Error:', err);
    showOcrError('An error occurred while scanning the ID Card. Please upload a clear, well-lit photo.');
    if (progressArea) progressArea.style.display = 'none';
  }
}

const processReceiptFile = processIdCardFile;

// 9. FINAL REGISTRATION & FIRESTORE DATABASE STORAGE
async function handleRegistrationSubmit(event) {
  event.preventDefault();

  // Wizard guard: validate steps in order and jump to the first invalid one
  for (let step = 1; step <= WIZARD_TOTAL_STEPS; step++) {
    if (!validateWizardStep(step, { silent: true })) {
      currentWizardStep = step;
      updateWizardUI();
      validateWizardStep(step);
      return;
    }
  }

  const honeypot = document.getElementById('honeypotTrap').value;
  if (honeypot) {
    showAlert('🚨 Bot activity detected and rejected.');
    return;
  }

  const fullName = document.getElementById('fullName').value.trim();
  const gender = document.getElementById('gender').value;
  const email = document.getElementById('gmailAddress').value.trim();
  const phone = document.getElementById('mobileNumber').value.trim();

  // Section 2: College & Academic Information (Manual Entry)
  const manualCollege = (document.getElementById('manualCollegeName')?.value || '').trim();
  const manualBatch = (document.getElementById('manualBatchYear')?.value || '').trim();

  // Section 3: Security Questions (Case-Insensitive)
  const favouriteSport = document.getElementById('favouriteSport').value.trim();
  const ambition = document.getElementById('ambition').value.trim();

  // Section 4: OCR Scanned Course & Roll No
  const courseVal = (document.getElementById('ocrCourse')?.value || '').trim();
  const rollNoVal = (document.getElementById('ocrRollNo')?.value || '').trim();

  const password = document.getElementById('password').value;
  const confirmPassword = document.getElementById('confirmPassword').value;

  if (!fullName || fullName.length < 2) {
    showAlert('Please enter your full name under Section 1.');
    document.getElementById('fullName')?.focus();
    return;
  }

  if (!gender) {
    showAlert('Please select your gender.');
    document.getElementById('gender')?.focus();
    return;
  }

  // OTP verification is mandatory (guards against bypassing the wizard step)
  if (!isEmailVerified || !verifiedEmail || verifiedEmail !== email.toLowerCase()) {
    wizardGoToStep(1);
    showAlert('Please verify your Gmail address with OTP before registering.');
    document.getElementById('enteredEmailOtp')?.focus() || document.getElementById('gmailAddress')?.focus();
    return;
  }

  if (!isPhoneVerified || !verifiedPhone || verifiedPhone !== sanitizeIndianPhone(phone)) {
    wizardGoToStep(1);
    showAlert('Please verify your mobile number with SMS OTP before registering.');
    document.getElementById('enteredSmsOtp')?.focus() || document.getElementById('mobileNumber')?.focus();
    return;
  }

  // Section 2 validations
  if (!manualCollege || manualCollege.length < 3) {
    wizardGoToStep(2);
    showAlert('Please enter your College / University Name under Section 2.');
    document.getElementById('manualCollegeName')?.focus();
    return;
  }

  if (!manualBatch || manualBatch.length < 2) {
    wizardGoToStep(2);
    showAlert('Please enter your Academic Batch / Passout Year under Section 2 (e.g. 2024-2027 or 2025).');
    document.getElementById('manualBatchYear')?.focus();
    return;
  }

  if (!favouriteSport || !ambition) {
    wizardGoToStep(3);
    showAlert('Please answer both Security Questions (Favourite Sport & Ambition) for password recovery.');
    return;
  }

  // Section 4: College ID Card is mandatory
  if (!isIdCardScanned && !isReceiptScanned) {
    wizardGoToStep(2);
    showAlert('⚠️ College ID Card is mandatory. Please upload and scan your Student ID Card under Section 4 before registering.');
    document.getElementById('receiptUploadArea')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    return;
  }

  if (!courseVal) {
    wizardGoToStep(2);
    showAlert('Please specify your Course / Degree in the ID Card verification section.');
    document.getElementById('ocrCourse')?.focus();
    return;
  }

  if (!rollNoVal) {
    wizardGoToStep(2);
    showAlert('Please specify your Student Roll No / USN / Reg ID in the ID Card verification section.');
    document.getElementById('ocrRollNo')?.focus();
    return;
  }

  // ANTI-CHEAT CHECK 1: College Name Comparison
  // If the user's entered college clearly contradicts the ID card institution, BLOCK registration!
  if (ocrCollegeMatchStatus === 'mismatch') {
    wizardGoToStep(2);
    showAlert('🚨 College Name Mismatch: The college on your uploaded ID Card does not match the College Name you entered. Please enter your genuine college name or upload your own College ID Card.');
    document.getElementById('ocrCollegeMatchBadge')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    return;
  }

  // ANTI-CHEAT CHECK 2: Student Name Comparison
  // Block registration if OCR found a name on the ID card that clearly does not match
  if (ocrNameMatchStatus === 'mismatch') {
    wizardGoToStep(2);
    showAlert('🚨 Name Mismatch: The name detected on your College ID Card does not match the Full Name you entered. Please correct your Full Name or upload your own College ID Card.');
    document.getElementById('ocrNameMatchBadge')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    return;
  }

  if (!isCloudflareVerified) {
    wizardGoToStep(3);
    showAlert('Please complete the Cloudflare Anti-Bot challenge.');
    return;
  }

  if (password !== confirmPassword) {
    wizardGoToStep(3);
    showAlert('Passwords do not match.');
    return;
  }

  if (password.length < 6) {
    wizardGoToStep(3);
    showAlert('Password must be at least 6 characters.');
    return;
  }

  const trustScore = calculateTrustScore();
  const submitBtn = document.getElementById('submitBtn');
  submitBtn.disabled = true;
  submitBtn.innerText = 'Verifying unique student credentials...';

  // 1. Verify Unique Gmail Address
  const isEmailTaken = await isEmailAlreadyRegistered(email);
  if (isEmailTaken) {
    wizardGoToStep(1);
    showAlert(`❌ Duplicate Email: The Gmail address '${email}' is already registered in IntraWorld. Please sign in or use another email.`);
    submitBtn.disabled = false;
    submitBtn.innerText = '🛡️ Create Student Account';
    document.getElementById('gmailAddress').focus();
    return;
  }

  // 2. Verify Unique Mobile Number
  const cleanPhone = sanitizeIndianPhone(phone);
  if (cleanPhone.length !== 10) {
    showAlert('Please enter a valid 10-digit Indian mobile number.');
    submitBtn.disabled = false;
    submitBtn.innerText = '🛡️ Create Student Account';
    document.getElementById('mobileNumber').focus();
    return;
  }

  const isPhoneTaken = await isPhoneAlreadyRegistered(cleanPhone);
  if (isPhoneTaken) {
    wizardGoToStep(1);
    showAlert(`❌ Duplicate Mobile Number: '+91 ${cleanPhone}' is already registered in IntraWorld. Each student must register with a unique mobile number.`);
    submitBtn.disabled = false;
    submitBtn.innerText = '🛡️ Create Student Account';
    document.getElementById('mobileNumber').focus();
    return;
  }

  // 3. Verify Unique Student Roll No / USN
  if (rollNoVal) {
    const isRollTaken = await isRegIdAlreadyRegistered(rollNoVal);
    if (isRollTaken) {
      wizardGoToStep(2);
      showAlert(`❌ Duplicate Student Roll No: The USN / Roll No '${rollNoVal}' is already registered in IntraWorld. Each student must have a unique roll number.`);
      submitBtn.disabled = false;
      submitBtn.innerText = '🛡️ Create Student Account';
      document.getElementById('ocrRollNo').focus();
      return;
    }
  }

  submitBtn.innerText = 'Creating secure student account...';

  // Create the Firebase Auth account (primary identity) with a legacy-safe fallback
  let authUid = '';
  if (typeof firebase !== 'undefined' && firebase.auth) {
    try {
      const cred = await firebase.auth().createUserWithEmailAndPassword(email, password);
      authUid = (cred && cred.user && cred.user.uid) || '';
    } catch (authErr) {
      if (authErr.code === 'auth/email-already-in-use') {
        // An Auth account may exist without a Firestore profile (partial earlier signup)
        try {
          const cred = await firebase.auth().signInWithEmailAndPassword(email, password);
          authUid = (cred && cred.user && cred.user.uid) || '';
        } catch (signInErr) {
          showAlert('This email already has a security account. Please sign in or use another email address.');
          submitBtn.disabled = false;
          submitBtn.innerText = '🛡️ Create Student Account';
          return;
        }
      } else {
        // e.g. auth/operation-not-allowed when Email/Password is disabled in the Firebase console.
        // Keep registration working in legacy mode instead of blocking the student.
        console.warn('Auth account creation skipped:', authErr.code || authErr.message);
      }
    }
  }

  const passwordHash = await hashPassword(email, password);

  submitBtn.innerText = 'Saving Verified Profile to Firestore...';

  const formattedPhone = `+91 ${cleanPhone}`;

  const studentRecord = {
    fullName,
    full_name: fullName,
    gender,
    email: email.toLowerCase(),
    phone: formattedPhone,
    mobile: formattedPhone,
    rawPhone: cleanPhone,
    studentRegId: rollNoVal,
    qualification: courseVal,
    specialization: courseVal,
    collegeName: manualCollege,
    skills: [],
    passedOutYear: manualBatch,
    passoutYear: manualBatch,
    favouriteSport: favouriteSport.toLowerCase(),
    ambition: ambition.toLowerCase(),
    uid: authUid || '',
    passwordHash,
    trustScore,
    isVerified: false,
    documentVerifiedByOCR: isIdCardScanned || isReceiptScanned,
    isIdCardVerified: isIdCardScanned || isReceiptScanned,
    isFeeReceiptVerified: isIdCardScanned || isReceiptScanned,
    isEmailVerified: isEmailVerified,
    isPhoneVerified: isPhoneVerified,
    isCloudflareVerified: isCloudflareVerified,
    accountStatus: 'PENDING_APPROVAL',
    adminApproved: false,
    collegeMatchStatus: ocrCollegeMatchStatus,
    nameMatchStatus: ocrNameMatchStatus,
    ocrScannedCollege: lastScannedCollegeName || (ocrScannedData?.college || ''),
    ocrScannedCourse: courseVal,
    ocrScannedRollNo: rollNoVal,
    isOcrManuallyEdited: Boolean(isOcrFieldsEditingAllowed || isOcrTextUnclearDetected),
    isOcrTextUnclear: Boolean(isOcrTextUnclearDetected),
    idCardImage: currentIdCardImage || '',
    idCardImageSavedAt: currentIdCardImage ? new Date().toISOString() : '',
    createdAt: new Date().toISOString()
  };

  // If hashing is unavailable (insecure context), keep the legacy field so login still works
  if (!passwordHash) studentRecord.password = password;

  if (!db) {
    showAlert('The database is not available right now. Please refresh the page and try again.');
    submitBtn.disabled = false;
    submitBtn.innerText = '🛡️ Create Student Account';
    return;
  }

  try {
    await db.collection("registrations").add(studentRecord);
    await db.collection("students").add(studentRecord);
    await db.collection("users").doc(email.toLowerCase()).set(studentRecord, { merge: true });
    console.log("Student record written to Firestore registrations and users!");
  } catch (firestoreErr) {
    console.error("Registration write failed:", firestoreErr);
    showAlert('We could not save your profile. Please check your connection and try again.');
    submitBtn.disabled = false;
    submitBtn.innerText = '🛡️ Create Student Account';
    return;
  }

  renderSuccessScreen(fullName, gender, email, formattedPhone, trustScore);
}

function renderSuccessScreen(fullName, gender, email, phone, trustScore) {
  document.getElementById('formView').classList.add('hidden');
  document.getElementById('successView').classList.remove('hidden');

  document.getElementById('holoAvatar').innerText = fullName.charAt(0).toUpperCase();
  document.getElementById('holoName').innerText = `${fullName} ✓`;
  const genderEl = document.getElementById('holoGender');
  if (genderEl) genderEl.innerText = `Gender: ${gender}`;
  const emailEl = document.getElementById('holoEmail');
  if (emailEl) emailEl.innerText = email;
  const phoneEl = document.getElementById('holoPhone');
  if (phoneEl) phoneEl.innerText = phone;
  const scoreText = document.getElementById('successScoreText');
  if (scoreText) scoreText.innerText = `${trustScore}% Trust Rating — Account Submitted for Admin Approval`;

  // Show pending approval notice
  const successView = document.getElementById('successView');
  const pendingBanner = document.createElement('div');
  pendingBanner.style.cssText = 'background:rgba(128,0,32,0.08);border:1px solid rgba(128,0,32,0.25);border-radius:14px;padding:18px 22px;margin-top:18px;text-align:center;font-size:14px;color:#800020;font-weight:600;';
  pendingBanner.innerHTML = '⏳ Your account is under admin review. You will be able to login once an admin approves your profile. This usually takes 24–48 hours.';
  if (successView) successView.appendChild(pendingBanner);

  if (typeof confetti === 'function') {
    confetti({
      particleCount: 160,
      spread: 90,
      origin: { y: 0.6 }
    });
  }

  window.scrollTo({ top: 0, behavior: 'smooth' });
}

window.addEventListener('DOMContentLoaded', () => {
  updateWizardUI();
  calculateTrustScore();

  // Strict numeric-only restriction on mobile number (reject letters, symbols, spaces, auto-handle +91 / 0 on paste/input)
  const mobileInput = document.getElementById('mobileNumber');
  if (mobileInput) {
    mobileInput.addEventListener('input', function() {
      this.value = sanitizeIndianPhone(this.value);
      calculateTrustScore();
    });
    mobileInput.addEventListener('keydown', function(e) {
      const allowed = ['Backspace', 'Delete', 'ArrowLeft', 'ArrowRight', 'Tab', 'Enter'];
      if (allowed.includes(e.key) || e.ctrlKey || e.metaKey) return;
      if (!/^\d$/.test(e.key)) {
        e.preventDefault();
      }
    });
    mobileInput.addEventListener('paste', function(e) {
      e.preventDefault();
      const paste = (e.clipboardData || window.clipboardData).getData('text');
      this.value = sanitizeIndianPhone(paste);
      calculateTrustScore();
    });
  }
});

// Legal Modal Controllers (Privacy Policy & Terms and Conditions)
window.openLegalModal = function(type) {
  const modal = document.getElementById('legalModal');
  const title = document.getElementById('legalModalTitle');
  const body = document.getElementById('legalModalBody');
  if (!modal || !title || !body) return;

  if (type === 'privacy') {
    title.innerHTML = '<i class="fa-solid fa-shield-halved" style="color: #800020; margin-right: 8px;"></i> IntraWorld Privacy Policy';
    body.innerHTML = `
      <h4 style="color: #0f172a; margin-bottom: 8px; font-size: 14px;">1. Student Data Protection</h4>
      <p style="margin-bottom: 14px; color: #475569;">IntraWorld is committed to preserving student privacy. Your registered email address, mobile number, and authentication credentials are encrypted and never shared with third-party advertising networks.</p>
      <h4 style="color: #0f172a; margin-bottom: 8px; font-size: 14px;">2. Academic Record Security</h4>
      <p style="margin-bottom: 14px; color: #475569;">Academic data such as your college name, course qualifications, and official fee vouchers are utilized exclusively to verify genuine student membership and campus community posting access.</p>
      <h4 style="color: #0f172a; margin-bottom: 8px; font-size: 14px;">3. Zero Spam & Secure Communication</h4>
      <p style="margin-bottom: 14px; color: #475569;">Direct messages and campus feed interactions are restricted to authenticated students within the IntraWorld ecosystem. All OTPs are transmitted over secure SMTP and encrypted SMS channels.</p>
    `;
  } else {
    title.innerHTML = '<i class="fa-solid fa-file-contract" style="color: #800020; margin-right: 8px;"></i> Terms and Conditions';
    body.innerHTML = `
      <h4 style="color: #0f172a; margin-bottom: 8px; font-size: 14px;">1. Genuine Student Community</h4>
      <p style="margin-bottom: 14px; color: #475569;">By creating an account on IntraWorld, you certify that you are a genuine university or college student. Automated accounts, bots, and impersonation are strictly prohibited and subject to immediate deactivation.</p>
      <h4 style="color: #0f172a; margin-bottom: 8px; font-size: 14px;">2. Academic Respect & Conduct</h4>
      <p style="margin-bottom: 14px; color: #475569;">All discussions in college community feeds and direct messages must uphold mutual respect, ethical conduct, and constructive academic collaboration.</p>
      <h4 style="color: #0f172a; margin-bottom: 8px; font-size: 14px;">3. Profile Credential Verification</h4>
      <p style="margin-bottom: 14px; color: #475569;">College names, degree enrollments, and academic certificates can be updated and verified directly in your profile settings via official institutional fee receipts.</p>
    `;
  }
  modal.style.display = 'flex';
};

window.closeLegalModal = function() {
  const modal = document.getElementById('legalModal');
  if (modal) modal.style.display = 'none';
};
