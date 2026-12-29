import { db, auth } from "./firebase-config.js";
import { deleteAccountData } from "./account-cleanup.js";
import { onAuthStateChanged, signOut, deleteUser } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-auth.js";
import { 
    doc, 
    setDoc,
    updateDoc, 
    deleteDoc,
    getDoc,
    collection, 
    query, 
    where, 
    getDocs 
} from "https://www.gstatic.com/firebasejs/10.8.0/firebase-firestore.js";

function escapeHtml(str) {
    if (str === null || str === undefined) return "";
    return String(str)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

function sanitizeUrl(url) {
    if (!url) return "";
    const clean = String(url).trim();
    if (/^(https?:\/\/|data:image\/(jpeg|png|gif|webp);base64,)/i.test(clean)) {
        return clean;
    }
    return "";
}

const DEFAULT_AVATAR = "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='%2338bdf8'><path d='M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm0 4c1.93 0 3.5 1.57 3.5 3.5S13.93 13 12 13s-3.5-1.57-3.5-3.5S10.07 6 12 6zm0 14c-2.03 0-3.8-.85-5.05-2.2.03-1.68 3.37-2.6 5.05-2.6s5.02.92 5.05 2.6C15.8 19.15 14.03 20 12 20z'/></svg>";

let selectedBase64Photo = null;
let activeDocId = null;
let activeCollection = "registrations";

function renderFields(user) {
    if (!user) return;
    
    const name = user.fullName || user.full_name || "Student User";
    const gender = user.gender || "";
    const email = user.email || "";
    const regId = user.studentRegId || user.regId || user.rollNo || "";
    let phone = user.mobileNumber || user.mobile || user.phone || "";
    if (phone && !phone.startsWith("+") && phone.replace(/\D/g, "").length === 10) {
        phone = "+91 " + phone.replace(/\D/g, "");
    }
    const qual = user.qualification || "";
    const college = user.collegeName || user.collegeOrUniversity || user.college || user.institution || "";
    const passout = user.passoutYear || user.passedOutYear || user.passout_year || "";
    const avatar = user.avatar || user.profilePhotoUrl || DEFAULT_AVATAR;

    const nameEl = document.getElementById("dbFullName");
    const genderEl = document.getElementById("dbGender");
    const emailEl = document.getElementById("dbEmail");
    const mobileEl = document.getElementById("dbMobile");
    const regIdEl = document.getElementById("dbRegId");
    const qualEl = document.getElementById("dbQualification");
    const collegeEl = document.getElementById("dbCollege");
    const passoutEl = document.getElementById("dbPassout");
    const preview = document.getElementById("avatarPreview");

    if (nameEl) nameEl.value = name;
    if (genderEl && gender) genderEl.value = gender;
    if (emailEl) emailEl.value = email;
    if (mobileEl) mobileEl.value = phone;
    if (regIdEl) regIdEl.value = regId;
    if (qualEl) qualEl.value = qual;
    if (collegeEl) collegeEl.value = college;
    if (passoutEl) passoutEl.value = passout;

    if (preview && avatar) preview.src = sanitizeUrl(avatar) || DEFAULT_AVATAR;

    const isVerified = user.isVerified === true || user.isFeeReceiptVerified === true || user.verificationStatus === "verified";
    const badgeEl = document.getElementById("dbVerificationBadge");
    if (badgeEl) {
        badgeEl.innerHTML = `
            <span class="status-badge ${isVerified ? 'status-verified' : 'status-pending'}">
                <i class="fa-solid ${isVerified ? 'fa-circle-check' : 'fa-clock'}"></i> ${isVerified ? 'Verified Student Member' : 'Pending Verification'}
            </span>
        `;
    }
}

// 1. Synchronous Instant Render from Session
function initRender() {
    try {
        const rawSession = localStorage.getItem("currentUser") || localStorage.getItem("intraWorldUser");
        if (rawSession) {
            const user = JSON.parse(rawSession);
            renderFields(user);
        }
    } catch (e) {
        console.warn("Local session read note:", e);
    }
}

// 2. Background Firestore Sync
async function syncFromFirestore(userEmail) {
    if (!userEmail || !db) return;
    try {
        let q = query(collection(db, "registrations"), where("email", "==", userEmail));
        let snap = await getDocs(q);

        if (snap.empty) {
            q = query(collection(db, "students"), where("email", "==", userEmail));
            snap = await getDocs(q);
            activeCollection = "students";
        }

        if (snap.empty) {
            q = query(collection(db, "users"), where("email", "==", userEmail));
            snap = await getDocs(q);
            activeCollection = "users";
        }

        if (!snap.empty) {
            const docSnap = snap.docs[0];
            activeDocId = docSnap.id;
            const data = docSnap.data();

            const currentRaw = localStorage.getItem("currentUser") || "{}";
            const currentObj = JSON.parse(currentRaw);
            const college = data.collegeName || data.collegeOrUniversity || data.college || data.institution || currentObj.collegeName || "";
            const merged = { ...currentObj, ...data, collegeName: college, id: activeDocId };
            
            localStorage.setItem("currentUser", JSON.stringify(merged));
            localStorage.setItem("intraWorldUser", JSON.stringify(merged));
            renderFields(merged);
        }
    } catch (err) {
        console.warn("Firestore sync note:", err.message);
    }
}

// Auth state listener for sync
if (auth) {
    onAuthStateChanged(auth, (user) => {
        const sessionRaw = localStorage.getItem("currentUser") || localStorage.getItem("intraWorldUser");
        const email = user?.email || (sessionRaw ? JSON.parse(sessionRaw).email : null);
        if (email) {
            syncFromFirestore(email);
        }
    });
}

// 3. WhatsApp-Style DP Upload & Compression
function setupPhotoUpload() {
    const fileInput = document.getElementById("dpFileInput");
    const saveDpBtn = document.getElementById("saveDpBtn");
    const toastMsg = document.getElementById("dpToastMsg");

    function showToast(msg, isSuccess = true) {
        if (!toastMsg) return;
        toastMsg.style.display = "flex";
        toastMsg.style.background = isSuccess ? "rgba(34, 197, 94, 0.15)" : "rgba(239, 68, 68, 0.15)";
        toastMsg.style.border = isSuccess ? "1px solid rgba(34, 197, 94, 0.4)" : "1px solid rgba(239, 68, 68, 0.4)";
        toastMsg.style.color = isSuccess ? "#4ade80" : "#f87171";
        toastMsg.innerHTML = `<i class="fa-solid ${isSuccess ? 'fa-circle-check' : 'fa-triangle-exclamation'}"></i> <span>${escapeHtml(msg)}</span>`;
        
        setTimeout(() => {
            toastMsg.style.display = "none";
        }, 5000);
    }

    if (fileInput) {
        fileInput.addEventListener("change", (e) => {
            const file = e.target.files[0];
            if (!file) return;

            const reader = new FileReader();
            reader.readAsDataURL(file);
            reader.onload = (event) => {
                const img = new Image();
                img.src = event.target.result;
                img.onload = () => {
                    const canvas = document.createElement("canvas");
                    const MAX_SIZE = 400;
                    let width = img.width;
                    let height = img.height;

                    if (width > height) {
                        if (width > MAX_SIZE) {
                            height *= MAX_SIZE / width;
                            width = MAX_SIZE;
                        }
                    } else {
                        if (height > MAX_SIZE) {
                            width *= MAX_SIZE / height;
                            height = MAX_SIZE;
                        }
                    }

                    canvas.width = width;
                    canvas.height = height;
                    const ctx = canvas.getContext("2d");
                    ctx.drawImage(img, 0, 0, width, height);

                    selectedBase64Photo = canvas.toDataURL("image/jpeg", 0.85);

                    const preview = document.getElementById("avatarPreview");
                    if (preview) preview.src = selectedBase64Photo;

                    if (saveDpBtn) saveDpBtn.style.display = "inline-flex";
                };
            };
        });
    }

    if (saveDpBtn) {
        saveDpBtn.addEventListener("click", async () => {
            if (!selectedBase64Photo) return;

            saveDpBtn.disabled = true;
            saveDpBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Saving...';

            try {
                let sessionUser = JSON.parse(localStorage.getItem("currentUser") || localStorage.getItem("intraWorldUser") || "{}");
                sessionUser.avatar = selectedBase64Photo;
                sessionUser.profilePhotoUrl = selectedBase64Photo;

                localStorage.setItem("currentUser", JSON.stringify(sessionUser));
                localStorage.setItem("intraWorldUser", JSON.stringify(sessionUser));

                const userEmail = (sessionUser.email || "").toLowerCase().trim();
                const photoPayload = {
                    avatar: selectedBase64Photo,
                    profilePhotoUrl: selectedBase64Photo,
                    updatedAt: new Date().toISOString()
                };

                // Permanently update Firestore across all collections
                if (userEmail && db) {
                    // 1. registrations
                    try {
                        const regSnap = await getDocs(query(collection(db, "registrations"), where("email", "==", userEmail)));
                        for (const d of regSnap.docs) {
                            await updateDoc(doc(db, "registrations", d.id), photoPayload);
                        }
                    } catch (e) {
                        console.warn("Update registrations photo note:", e.message);
                    }

                    // 2. students
                    try {
                        const studSnap = await getDocs(query(collection(db, "students"), where("email", "==", userEmail)));
                        for (const d of studSnap.docs) {
                            await updateDoc(doc(db, "students", d.id), photoPayload);
                        }
                    } catch (e) {
                        console.warn("Update students photo note:", e.message);
                    }

                    // 3. users (use setDoc with merge so it creates or merges permanently)
                    try {
                        await setDoc(doc(db, "users", userEmail), photoPayload, { merge: true });
                    } catch (e) {
                        console.warn("Update users doc photo note:", e.message);
                    }

                    // 4. active document if different
                    if (activeDocId) {
                        try {
                            await updateDoc(doc(db, activeCollection, activeDocId), photoPayload);
                        } catch (e) {
                            console.warn("Update active doc photo note:", e.message);
                        }
                    }
                }

                // Update avatar previews across page
                const preview = document.getElementById("avatarPreview");
                if (preview) preview.src = selectedBase64Photo;

                showToast("Profile picture updated and saved permanently!");
                saveDpBtn.style.display = "none";
            } catch (err) {
                console.error("Save avatar error:", err);
                showToast("Saved to current session! (" + err.message + ")", true);
            } finally {
                saveDpBtn.disabled = false;
                saveDpBtn.innerHTML = '<i class="fa-solid fa-circle-check"></i> Save Photo Permanently';
            }
        });
    }
}

// 4. Deactivate & Delete Account Logic
function setupAccountDeactivation() {
    const deactivateBtn = document.getElementById("deactivateAccountBtn");
    const modal = document.getElementById("deactivateModal");
    const cancelBtn = document.getElementById("cancelDeactivateBtn");
    const confirmBtn = document.getElementById("confirmDeactivateBtn");

    if (deactivateBtn && modal) {
        deactivateBtn.addEventListener("click", () => {
            modal.style.display = "flex";
        });
    }

    if (cancelBtn && modal) {
        cancelBtn.addEventListener("click", () => {
            modal.style.display = "none";
        });
    }

    if (confirmBtn) {
        confirmBtn.addEventListener("click", async () => {
            confirmBtn.disabled = true;
            confirmBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Deleting Database Record...';

            try {
                const sessionRaw = localStorage.getItem("currentUser") || localStorage.getItem("intraWorldUser");
                const sessionUser = sessionRaw ? JSON.parse(sessionRaw) : {};
                const userEmail = (sessionUser.email || "").trim().toLowerCase();
                const authEmail = (auth && auth.currentUser && auth.currentUser.email || "").trim().toLowerCase();
                const targetEmail = userEmail || authEmail;

                if (!targetEmail) {
                    throw new Error("No signed-in account was found.");
                }

                // Removes registrations, students and users records, then the login account
                const result = await deleteAccountData(targetEmail);
                console.log("Account removal result:", result);

                if (result.deleted === 0 && !result.authDeleted) {
                    throw new Error(result.errors[0] || "The database records could not be removed.");
                }

                // Make sure no session is left behind
                if (auth && auth.currentUser) {
                    try {
                        await signOut(auth);
                    } catch (soErr) {}
                }

                localStorage.clear();
                sessionStorage.clear();

                alert(`✅ Your account and all database records have been permanently removed from IntraWorld.`);
                window.location.replace("index.html");

            } catch (error) {
                console.error("Account deactivation error:", error);
                alert("Could not remove your account: " + (error.message || "Unknown error.") + "\n\nYour records are still in the database. Please try again.");
                confirmBtn.disabled = false;
                confirmBtn.innerHTML = '<i class="fa-solid fa-trash-can"></i> Yes, Delete My Account';
            }
        });
    }

    // Explicit Logout Handler
    
    document.getElementById("logoutBtn")?.addEventListener("click", (e) => {
        e.preventDefault();
        localStorage.clear();
        sessionStorage.clear();
        window.location.replace("index.html");
    });

}

// 6. Inline Personal Credentials Editor
// Only email and mobile number are editable. Each change is confirmed through
// the other channel: new phone -> OTP to the current email, new email -> OTP to
// the current phone. Every other field on the record stays locked.
function setupPersonalCredentialsEditor() {
    const btnEdit = document.getElementById("btnEditCredentials");
    const btnSave = document.getElementById("btnSaveCredentials");
    const btnCancel = document.getElementById("btnCancelEdit");

    const nameEl = document.getElementById("dbFullName");
    const genderEl = document.getElementById("dbGender");
    const regIdEl = document.getElementById("dbRegId");
    const qualEl = document.getElementById("dbQualification");
    const passoutEl = document.getElementById("dbPassout");
    const collegeEl = document.getElementById("dbCollege");
    const emailEl = document.getElementById("dbEmail");
    const mobileEl = document.getElementById("dbMobile");

    const verifyPanel = document.getElementById("credentialVerifyPanel");
    const verifyNotice = document.getElementById("credentialVerifyNotice");
    const emailOtpBlock = document.getElementById("emailOtpBlock");
    const smsOtpBlock = document.getElementById("smsOtpBlock");
    const emailOtpTarget = document.getElementById("emailOtpTarget");
    const smsOtpTarget = document.getElementById("smsOtpTarget");
    const emailOtpInput = document.getElementById("credentialEmailOtp");
    const smsOtpInput = document.getElementById("credentialSmsOtp");
    const btnVerifyEmail = document.getElementById("btnVerifyCredentialEmailOtp");
    const btnVerifySms = document.getElementById("btnVerifyCredentialSmsOtp");
    const verifyStatus = document.getElementById("credentialVerifyStatus");

    const API_BASE_URL = (window.INTRAWORLD_CONFIG && window.INTRAWORLD_CONFIG.apiBaseUrl) || "";
    // Web3Forms access key (public by design). The email OTP call runs in the browser.
    const WEB3FORMS_ACCESS_KEY = (window.INTRAWORLD_CONFIG && window.INTRAWORLD_CONFIG.web3formsAccessKey) || "";

    let originalValues = { email: "", mobile: "" };
    let pendingChange = null;

    function getSessionUser() {
        try {
            const raw = localStorage.getItem("currentUser") || localStorage.getItem("intraWorldUser");
            return raw ? JSON.parse(raw) : {};
        } catch (e) {
            return {};
        }
    }

    function normalizePhone(value) {
        const digits = String(value || "").replace(/\D/g, "");
        const local = digits.length === 12 && digits.startsWith("91")
            ? digits.slice(2)
            : digits.length === 11 && digits.startsWith("0")
                ? digits.slice(1)
                : digits;
        return local.length === 10 ? "+91" + local : "";
    }

    function isValidEmail(value) {
        return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || "").trim());
    }

    function showVerifyStatus(message, type) {
        if (!verifyStatus) return;
        const style = type === "success"
            ? { bg: "rgba(5, 150, 105, 0.1)", border: "1px solid rgba(5, 150, 105, 0.35)", color: "#047857", icon: "fa-circle-check" }
            : type === "error"
                ? { bg: "rgba(239, 68, 68, 0.1)", border: "1px solid rgba(239, 68, 68, 0.35)", color: "#b91c1c", icon: "fa-triangle-exclamation" }
                : { bg: "rgba(128, 0, 32, 0.08)", border: "1px solid rgba(128, 0, 32, 0.25)", color: "#800020", icon: "fa-circle-info" };

        verifyStatus.style.display = "flex";
        verifyStatus.style.background = style.bg;
        verifyStatus.style.border = style.border;
        verifyStatus.style.color = style.color;
        verifyStatus.innerHTML = `<i class="fa-solid ${style.icon}"></i><span>${escapeHtml(message)}</span>`;
    }

    function toggleEdit(isEditing) {
        if (btnEdit) btnEdit.style.display = isEditing ? "none" : "inline-flex";
        if (btnSave) btnSave.style.display = isEditing ? "inline-flex" : "none";
        if (btnCancel) btnCancel.style.display = isEditing ? "inline-flex" : "none";

        // Academic and identity fields are never editable from this panel.
        [nameEl, genderEl, regIdEl, qualEl, passoutEl, collegeEl].forEach((el) => {
            if (!el) return;
            el.disabled = true;
            el.style.borderColor = "#e2e8f0";
            el.style.background = "#f8fafc";
            el.style.color = "#64748b";
        });

        // Only email and mobile number can be edited.
        [emailEl, mobileEl].forEach((el) => {
            if (!el) return;
            el.disabled = !isEditing;
            el.readOnly = !isEditing;
            el.style.borderColor = isEditing ? "#800020" : "#cbd5e1";
            el.style.background = isEditing ? "#ffffff" : "#f8fafc";
            el.style.color = isEditing ? "#0f172a" : "#64748b";
        });
    }

    function resetVerification() {
        pendingChange = null;
        if (verifyPanel) verifyPanel.style.display = "none";
        if (verifyStatus) verifyStatus.style.display = "none";
        if (emailOtpBlock) emailOtpBlock.style.display = "none";
        if (smsOtpBlock) smsOtpBlock.style.display = "none";
        if (emailOtpInput) { emailOtpInput.value = ""; emailOtpInput.disabled = false; }
        if (smsOtpInput) { smsOtpInput.value = ""; smsOtpInput.disabled = false; }
        if (btnVerifyEmail) { btnVerifyEmail.disabled = false; btnVerifyEmail.innerHTML = "Verify"; }
        if (btnVerifySms) { btnVerifySms.disabled = false; btnVerifySms.innerHTML = "Verify"; }
        if (btnSave) {
            btnSave.disabled = false;
            btnSave.innerHTML = '<i class="fa-solid fa-floppy-disk"></i> Save Changes';
        }
    }

    async function sendEmailOtp(email, fullName) {
        const otp = String(Math.floor(100000 + Math.random() * 900000));
        if (WEB3FORMS_ACCESS_KEY) {
            // Web3Forms delivers the message to the Gmail inbox that owns the access key.
            const res = await fetch("https://api.web3forms.com/submit", {
                method: "POST",
                headers: { "Content-Type": "application/json", "Accept": "application/json" },
                body: JSON.stringify({
                    access_key: WEB3FORMS_ACCESS_KEY,
                    subject: `IntraWorld OTP for ${email}: ${otp}`,
                    from_name: "IntraWorld",
                    email,
                    replyto: email,
                    message: `Hello ${fullName || 'Student'},\n\nYour 6-digit IntraWorld verification code is: ${otp}\n\nAccount email: ${email}\nThis code is valid for 10 minutes. Do not share it.\n\nSaajan & Team - IntraWorld`
                })
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || data.success === false) {
                throw new Error(data.message || "Email OTP could not be sent through Web3Forms.");
            }
        } else if (API_BASE_URL) {
            const res = await fetch(`${API_BASE_URL}/api/send-email-otp`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ email, fullName: fullName || "", otp })
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || !data.success) {
                throw new Error(data.message || `Email OTP service unavailable (HTTP ${res.status}). Check apiBaseUrl in js/app-config.js.`);
            }
        } else {
            throw new Error("Email OTP service is not configured.");
        }
        pendingChange.emailOtp = otp;
        pendingChange.emailOtpExpiresAt = Date.now() + 10 * 60 * 1000;
    }

    async function sendSmsOtp(phone) {
        const res = await fetch(`${API_BASE_URL}/api/send-sms-otp`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ phone })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success || !data.sessionId) {
            throw new Error(data.message || `SMS OTP service unavailable (HTTP ${res.status}). Check apiBaseUrl in js/app-config.js.`);
        }
        pendingChange.smsSessionId = data.sessionId;
    }

    async function isCredentialInUse(field, value, currentEmail) {
        if (!db || !value) return false;
        for (const colName of ["users", "registrations", "students"]) {
            try {
                const snap = await getDocs(query(collection(db, colName), where(field, "==", value)));
                for (const d of snap.docs) {
                    const owner = String(d.data().email || d.id || "").toLowerCase();
                    if (owner && owner !== currentEmail) return true;
                }
            } catch (e) {
                // Rules may block a collection; uniqueness is best-effort.
            }
        }
        return false;
    }

    async function persistCredentialChanges(newEmail, newMobile) {
        const session = getSessionUser();
        const oldEmail = (session.email || "").toLowerCase().trim();
        const payload = {
            email: newEmail,
            mobileNumber: newMobile,
            mobile: newMobile,
            phone: newMobile,
            updatedAt: new Date().toISOString()
        };

        if (db && oldEmail) {
            for (const colName of ["registrations", "students"]) {
                try {
                    const snap = await getDocs(query(collection(db, colName), where("email", "==", oldEmail)));
                    for (const d of snap.docs) {
                        await updateDoc(doc(db, colName, d.id), payload);
                    }
                } catch (e) {
                    console.warn(`Update ${colName} credentials note:`, e.message);
                }
            }

            // users/{email} is keyed by email, so copy the record to the new key.
            try {
                const oldRef = doc(db, "users", oldEmail);
                const oldSnap = await getDoc(oldRef);
                const oldData = oldSnap.exists() ? oldSnap.data() : {};
                await setDoc(doc(db, "users", newEmail), { ...oldData, ...payload }, { merge: true });
            } catch (e) {
                console.warn("Update users credentials note:", e.message);
            }

            if (activeDocId) {
                try {
                    await updateDoc(doc(db, activeCollection, activeDocId), payload);
                } catch (e) {
                    console.warn("Update active credentials note:", e.message);
                }
            }
        }

        const merged = { ...session, ...payload };
        localStorage.setItem("currentUser", JSON.stringify(merged));
        localStorage.setItem("intraWorldUser", JSON.stringify(merged));
        renderFields(merged);
    }

    async function finishVerificationIfComplete() {
        if (!pendingChange) return;
        const emailOk = !pendingChange.mobileChanged || pendingChange.emailVerified;
        const smsOk = !pendingChange.emailChanged || pendingChange.smsVerified;
        if (!emailOk || !smsOk) return;

        if (btnSave) {
            btnSave.disabled = true;
            btnSave.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Saving...';
        }

        try {
            await persistCredentialChanges(pendingChange.newEmail, pendingChange.newMobile);
            resetVerification();
            toggleEdit(false);

            const successAlert = document.getElementById("receiptSuccessAlert");
            const successText = document.getElementById("receiptSuccessText");
            if (successAlert && successText) {
                successText.textContent = "Email / mobile updated after cross-channel verification.";
                successAlert.style.display = "inline-flex";
                setTimeout(() => { successAlert.style.display = "none"; }, 6000);
            }
        } catch (err) {
            showVerifyStatus("Verification passed, but saving failed: " + err.message, "error");
            if (btnSave) {
                btnSave.disabled = false;
                btnSave.innerHTML = '<i class="fa-solid fa-floppy-disk"></i> Save Changes';
            }
        }
    }

    if (btnEdit) {
        btnEdit.addEventListener("click", () => {
            originalValues = {
                email: emailEl?.value || "",
                mobile: mobileEl?.value || ""
            };
            pendingChange = null;
            toggleEdit(true);
            if (emailEl) emailEl.focus();
        });
    }

    if (btnCancel) {
        btnCancel.addEventListener("click", () => {
            if (emailEl) emailEl.value = originalValues.email;
            if (mobileEl) mobileEl.value = originalValues.mobile;
            resetVerification();
            toggleEdit(false);
        });
    }

    if (btnSave) {
        btnSave.addEventListener("click", async () => {
            if (pendingChange) return; // an OTP round is already in progress

            const session = getSessionUser();
            const currentEmail = (session.email || "").toLowerCase().trim();
            const currentMobile = normalizePhone(session.mobileNumber || session.mobile || session.phone || "");
            const newEmail = (emailEl?.value || "").trim().toLowerCase();
            const newMobile = normalizePhone(mobileEl?.value || "");

            if (!isValidEmail(newEmail)) {
                alert("Please enter a valid email address.");
                emailEl?.focus();
                return;
            }
            if (!newMobile) {
                alert("Please enter a valid 10-digit Indian mobile number.");
                mobileEl?.focus();
                return;
            }

            const emailChanged = newEmail !== currentEmail;
            const mobileChanged = newMobile !== currentMobile;

            if (!emailChanged && !mobileChanged) {
                alert("No changes to save.");
                toggleEdit(false);
                return;
            }

            if (mobileChanged && !currentEmail) {
                alert("Your current email is missing, so a mobile number change cannot be verified.");
                return;
            }
            if (emailChanged && !currentMobile) {
                alert("Your current mobile number is missing, so an email change cannot be verified.");
                return;
            }

            btnSave.disabled = true;
            btnSave.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Sending OTP...';

            try {
                if (emailChanged && await isCredentialInUse("email", newEmail, currentEmail)) {
                    throw new Error("That email is already linked to another IntraWorld account.");
                }
                if (mobileChanged) {
                    const digits = newMobile.replace(/\D/g, "").slice(-10);
                    for (const candidate of [digits, "+91" + digits]) {
                        if (await isCredentialInUse("mobileNumber", candidate, currentEmail)) {
                            throw new Error("That mobile number is already linked to another IntraWorld account.");
                        }
                    }
                }

                pendingChange = {
                    currentEmail,
                    currentMobile,
                    newEmail,
                    newMobile,
                    emailChanged,
                    mobileChanged,
                    emailVerified: false,
                    smsVerified: false,
                    emailOtp: "",
                    emailOtpExpiresAt: 0,
                    smsSessionId: ""
                };

                // Cross-channel rule: new phone -> OTP to old email; new email -> OTP to old phone.
                if (mobileChanged) await sendEmailOtp(currentEmail, session.fullName);
                if (emailChanged) await sendSmsOtp(currentMobile);

                if (verifyPanel) verifyPanel.style.display = "block";
                if (emailOtpTarget) emailOtpTarget.textContent = currentEmail;
                if (smsOtpTarget) smsOtpTarget.textContent = currentMobile;
                if (emailOtpBlock) emailOtpBlock.style.display = mobileChanged ? "block" : "none";
                if (smsOtpBlock) smsOtpBlock.style.display = emailChanged ? "block" : "none";
                if (emailOtpInput) emailOtpInput.value = "";
                if (smsOtpInput) smsOtpInput.value = "";

                const requested = [];
                if (mobileChanged) requested.push("a code to your current email");
                if (emailChanged) requested.push("a code to your current mobile");
                if (verifyNotice) {
                    verifyNotice.textContent = `We sent ${requested.join(" and ")}. Enter the code(s) below to confirm the change.`;
                }

                btnSave.innerHTML = '<i class="fa-solid fa-hourglass-half"></i> Awaiting OTP verification';
                showVerifyStatus("OTP sent. Verification is required before the change is saved.", "info");
            } catch (err) {
                pendingChange = null;
                resetVerification();
                if (verifyPanel) verifyPanel.style.display = "block";
                showVerifyStatus(err.message, "error");
            }
        });
    }

    if (btnVerifyEmail) {
        btnVerifyEmail.addEventListener("click", () => {
            if (!pendingChange) return;
            const entered = (emailOtpInput?.value || "").trim();

            if (!pendingChange.emailOtp || Date.now() > pendingChange.emailOtpExpiresAt) {
                showVerifyStatus("The email OTP expired. Cancel and request a new one.", "error");
                return;
            }
            if (entered !== pendingChange.emailOtp) {
                showVerifyStatus("Incorrect email OTP. Please try again.", "error");
                return;
            }

            pendingChange.emailVerified = true;
            if (btnVerifyEmail) btnVerifyEmail.disabled = true;
            if (emailOtpInput) emailOtpInput.disabled = true;
            showVerifyStatus("Email OTP verified.", "success");
            finishVerificationIfComplete();
        });
    }

    if (btnVerifySms) {
        btnVerifySms.addEventListener("click", async () => {
            if (!pendingChange) return;
            const entered = (smsOtpInput?.value || "").trim();
            if (!entered) {
                showVerifyStatus("Please enter the SMS code.", "error");
                return;
            }

            btnVerifySms.disabled = true;
            btnVerifySms.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i>';

            try {
                const res = await fetch(`${API_BASE_URL}/api/verify-sms-otp`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ sessionId: pendingChange.smsSessionId, otp: entered })
                });
                const data = await res.json().catch(() => ({}));
                if (!res.ok || !data.success) {
                    throw new Error(data.message || "Invalid SMS OTP.");
                }
                pendingChange.smsVerified = true;
                if (smsOtpInput) smsOtpInput.disabled = true;
                showVerifyStatus("Mobile OTP verified.", "success");
                finishVerificationIfComplete();
            } catch (err) {
                btnVerifySms.disabled = false;
                btnVerifySms.innerHTML = "Verify";
                showVerifyStatus(err.message, "error");
            }
        });
    }
}

// Initialize on DOM Ready
if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => {
        initRender();
        setupPhotoUpload();
        setupAccountDeactivation();
        setupPersonalCredentialsEditor();
    });
} else {
    initRender();
    setupPhotoUpload();
    setupAccountDeactivation();
    setupPersonalCredentialsEditor();
}
