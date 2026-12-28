import { auth, db } from "./firebase-config.js";
import { onAuthStateChanged } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-auth.js";
import { collection, getDocs, deleteDoc, doc } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-firestore.js";
import { deleteAccountData } from "./account-cleanup.js";

const table = document.getElementById("userTable");
const totalUsers = document.getElementById("totalUsers");
const ocrVerifiedUsers = document.getElementById("ocrVerifiedUsers");
const verifiedUsers = document.getElementById("verifiedUsers");
const search = document.getElementById("search");

let users = [];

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
    if (!url) return "https://via.placeholder.com/50";
    const clean = String(url).trim();
    if (/^(https?:\/\/|data:image\/(jpeg|png|gif|webp);base64,)/i.test(clean)) {
        return clean;
    }
    return "https://via.placeholder.com/50";
}

function verifyAdminSession() {
    try {
        const raw = localStorage.getItem("currentUser") || localStorage.getItem("intraWorldUser");
        if (!raw) return false;
        const u = JSON.parse(raw);
        return u && (u.role === "admin" || u.email === "admin@intraworld.com" || u.email === "saajand34@gmail.com");
    } catch {
        return false;
    }
}

onAuthStateChanged(auth, (user) => {
    const isLocalAdmin = verifyAdminSession();
    const isAuthAdmin = user && (user.email === "admin@intraworld.com" || user.email === "saajand34@gmail.com");

    if (!isLocalAdmin && !isAuthAdmin) {
        window.location.replace("login.html");
        return;
    }

    loadUsers();
});

async function loadUsers() {
    if (table) {
        table.innerHTML = `<tr><td colspan="12" style="text-align: center; padding: 20px; color: #d4af37;">Loading student directory...</td></tr>`;
    }
    users = [];

    try {
        const seenEmails = new Set();
        for (const colSource of ["registrations", "students", "users"]) {
            const snapshot = await getDocs(collection(db, colSource));
            snapshot.forEach((docSnap) => {
                const data = docSnap.data();
                const emailKey = (data.email || "").toLowerCase().trim();
                if (emailKey) {
                    if (seenEmails.has(emailKey)) return;
                    seenEmails.add(emailKey);
                }
                data.id = docSnap.id;
                data.collectionSource = colSource;
                users.push(data);
            });
        }

        updateStats();
    } catch (error) {
        console.error("Database query error:", error.message);
        if (table) {
            table.innerHTML = `<tr><td colspan="12" style="text-align: center; color: #ef4444; padding: 20px;">Failed to load records from Firestore: ${escapeHtml(error.message)}</td></tr>`;
        }
        return;
    }

    try {
        displayUsers();
    } catch (renderError) {
        console.error("Render error:", renderError);
        if (table) {
            table.innerHTML = `<tr><td colspan="12" style="text-align: center; color: #ef4444; padding: 20px;">Error rendering directory table: ${escapeHtml(renderError.message)}</td></tr>`;
        }
    }
}

function updateStats() {
    if (totalUsers) totalUsers.textContent = users.length;
    if (ocrVerifiedUsers) {
        ocrVerifiedUsers.textContent = users.filter((u) => u.documentVerifiedByOCR === true || u.isDocVerified === true).length;
    }
    if (verifiedUsers) {
        verifiedUsers.textContent = users.filter((u) => u.verificationStatus === "verified" || u.isVerified === true).length;
    }
}

function displayUsers() {
    if (!table) return;
    table.innerHTML = "";

    const filter = search ? search.value.toLowerCase().trim() : "";

    const filteredUsers = users.filter((user) => {
        const name = (user.fullName || user.full_name || "").toLowerCase();
        const email = (user.email || "").toLowerCase();
        const college = (user.collegeOrUniversity || user.collegeName || user.college || "").toLowerCase();
        const state = (user.state || "").toLowerCase();
        const qualification = (user.qualification || "").toLowerCase();

        return (
            name.includes(filter) ||
            email.includes(filter) ||
            college.includes(filter) ||
            qualification.includes(filter)
        );
    });

    if (filteredUsers.length === 0) {
        table.innerHTML = `<tr><td colspan="12" style="text-align: center; padding: 20px; color: #d6d3d1;">No matching student records found.</td></tr>`;
        return;
    }

    filteredUsers.forEach((user) => {
        try {
            const photo = sanitizeUrl(user.avatar || user.profilePhotoUrl);
            const fullName = escapeHtml(user.fullName || user.full_name || "N/A");
            const gender = escapeHtml(user.gender || "Not Specified");
            const email = escapeHtml(user.email || "N/A");
            const qualification = escapeHtml(user.qualification || user.specialization || user.course || "N/A");
            let rawPhone = user.mobileNumber || user.mobile || user.phone || "";
            if (rawPhone && !rawPhone.startsWith("+") && rawPhone.replace(/\D/g, "").length === 10) {
                rawPhone = "+91 " + rawPhone.replace(/\D/g, "");
            }
            const mobile = escapeHtml(rawPhone || "N/A");
            const college = escapeHtml(user.collegeOrUniversity || user.collegeName || user.college || "N/A");
            const passout = escapeHtml(user.passoutYear || user.passedOutYear || user.passout_year || "N/A");
            const isOCR = user.documentVerifiedByOCR === true || user.isFeeReceiptVerified === true || user.isDocVerified === true;

            const isPending = user.accountStatus === "PENDING_APPROVAL" || (user.adminApproved === false && user.accountStatus !== "REJECTED");
            const isRejected = user.accountStatus === "REJECTED";

            let statusBadge = "";
            if (isRejected) {
                statusBadge = `<span class="status-badge" style="background: rgba(239, 68, 68, 0.15); color: #dc2626; border: 1px solid rgba(239, 68, 68, 0.3);">Rejected</span>`;
            } else if (isPending) {
                statusBadge = `<span class="status-badge" style="background: rgba(128, 0, 32, 0.08); color: #800020; border: 1px solid rgba(128, 0, 32, 0.25);">Pending</span>`;
            } else {
                statusBadge = `<span class="status-badge status-verified">${isOCR ? "Verified (ID Card)" : "Active"}</span>`;
            }

            let regDate = "N/A";
            if (user.createdAt) {
                try {
                    regDate = user.createdAt.toDate ? user.createdAt.toDate().toLocaleDateString() : new Date(user.createdAt).toLocaleDateString();
                } catch {
                    regDate = "Recently";
                }
            }

            const tr = document.createElement("tr");
            tr.innerHTML = `
                <td><img class="profile" src="${photo}" alt="Student" onerror="this.src='https://via.placeholder.com/50'"></td>
                <td><strong>${fullName}</strong></td>
                <td><span style="background: rgba(128, 0, 32, 0.08); color: #800020; padding: 3px 8px; border-radius: 12px; font-size: 11.5px; font-weight: 600;">${gender}</span></td>
                <td>${email}</td>
                <td>${mobile}</td>
                <td>${qualification}</td>
                <td>${college}</td>
                <td>${passout}</td>
                <td>${escapeHtml(regDate)}</td>
                <td>${statusBadge}</td>
                <td>
                    <button class="delete" type="button">Delete</button>
                </td>
            `;

            const deleteBtn = tr.querySelector(".delete");
            deleteBtn.addEventListener("click", async () => {
                const label = user.fullName || user.email || "this student";
                const ok = confirm(`Delete the account of ${label}?\n\nAll database records are removed and the student can no longer log in. This cannot be undone.`);
                if (!ok) return;

                deleteBtn.disabled = true;
                deleteBtn.textContent = "...";

                try {
                    const email = (user.email || "").trim().toLowerCase();

                    if (email) {
                        // Removes registrations, students, users records and the login account
                        const res = await deleteAccountData(email);
                        if (res.deleted === 0 && !res.authDeleted) {
                            throw new Error(res.errors[0] || "No record was removed. Check the Firestore permissions.");
                        }
                        users = users.filter((u) => (u.email || "").trim().toLowerCase() !== email);
                    } else {
                        // Record without an email: remove just this document
                        await deleteDoc(doc(db, user.collectionSource || "registrations", user.id));
                        users = users.filter((u) => u.id !== user.id);
                    }

                    tr.remove();
                    updateStats();
                } catch (err) {
                    console.error("Delete failure:", err);
                    alert("Could not remove the account: " + err.message);
                    deleteBtn.disabled = false;
                    deleteBtn.textContent = "Delete";
                }
            });

            table.appendChild(tr);
        } catch (rowErr) {
            console.error("Error rendering user row:", rowErr, user);
        }
    });
}

if (search) {
    search.addEventListener("input", displayUsers);
}