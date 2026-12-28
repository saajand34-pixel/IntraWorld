// Shared account removal helper.
//
// Removes every Firestore record of one student, so the account can no longer
// log in. It first asks the server (Cloud Function `deleteStudentAccount`),
// which also deletes the Firebase Auth login. If the function is not deployed,
// it deletes the Firestore records from the browser instead.

import { auth, db, functions } from "./firebase-config.js";
import {
    collection,
    deleteDoc,
    doc,
    getDoc,
    getDocs,
    query,
    where
} from "https://www.gstatic.com/firebasejs/10.8.0/firebase-firestore.js";
import { httpsCallable } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-functions.js";

const PROFILE_COLLECTIONS = ["registrations", "students", "users"];

/**
 * Delete every record of one account.
 * @param {string} email - account email
 * @returns {Promise<{deleted:number, authDeleted:boolean, errors:string[]}>}
 */
export async function deleteAccountData(email) {
    const cleanEmail = (email || "").trim().toLowerCase();
    const result = { deleted: 0, authDeleted: false, errors: [] };

    if (!cleanEmail) {
        result.errors.push("No email address given.");
        return result;
    }
    if (!db) {
        result.errors.push("Database is not available.");
        return result;
    }

    // 1. Server delete (also removes the Firebase Auth login)
    try {
        const removeAccount = httpsCallable(functions, "deleteStudentAccount");
        const res = await removeAccount({ email: cleanEmail });
        const data = (res && res.data) || {};
        if (data.success) {
            result.deleted += Number(data.deleted || 0);
            result.authDeleted = data.authDeleted === true;
            return result;
        }
        result.errors.push(data.message || "Server did not delete the account.");
    } catch (err) {
        console.warn("Server delete note:", err.code || err.message);
        result.errors.push(err.message || "Server delete failed.");
    }

    // 2. Browser fallback: remove the Firestore records
    for (const colName of PROFILE_COLLECTIONS) {
        if (colName === "users") {
            try {
                const userRef = doc(db, "users", cleanEmail);
                const userSnap = await getDoc(userRef);
                if (userSnap.exists()) {
                    await deleteDoc(userRef);
                    result.deleted += 1;
                }
            } catch (e) { /* document may not exist */ }
        }
        try {
            const snap = await getDocs(query(collection(db, colName), where("email", "==", cleanEmail)));
            for (const d of snap.docs) {
                try {
                    await deleteDoc(doc(db, colName, d.id));
                    result.deleted += 1;
                } catch (e) {
                    result.errors.push(`${colName} record: ${e.message}`);
                }
            }
        } catch (e) {
            result.errors.push(`${colName} lookup: ${e.message}`);
        }
    }

    // 3. Remove the signed-in Firebase Auth user when it is this account
    const current = auth && auth.currentUser;
    if (current && (current.email || "").toLowerCase() === cleanEmail) {
        try {
            const { deleteUser } = await import("https://www.gstatic.com/firebasejs/10.8.0/firebase-auth.js");
            await deleteUser(current);
            result.authDeleted = true;
        } catch (e) {
            console.warn("Auth delete note:", e.code || e.message);
            result.errors.push("Login account kept: " + (e.code || e.message));
        }
    }

    return result;
}
