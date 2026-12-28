import { getAuthenticatedUser } from './auth-check.js';
import { db } from './firebase-config.js';
import { collection, getDocs, query } from 'https://www.gstatic.com/firebasejs/10.8.0/firebase-firestore.js';

document.addEventListener('DOMContentLoaded', async () => {
    const user = getAuthenticatedUser();
    if (!user) return;

    const nameSpan = document.getElementById('welcomeStudentName');
    if (nameSpan && user.fullName) nameSpan.textContent = user.fullName;

    // Real connection counter from the connection graph written by connect.js
    const connEl = document.getElementById('connections');
    if (!connEl || !db) return;

    try {
        const peerIds = new Set();
        const ownerIds = [user.email, user.id]
            .filter(Boolean)
            .map(v => String(v).trim())
            .filter((v, i, arr) => arr.indexOf(v) === i);

        for (const ownerId of ownerIds) {
            const snap = await getDocs(query(collection(db, 'users', ownerId, 'connections')));
            snap.forEach((d) => {
                peerIds.add(d.id.toLowerCase());
                const data = d.data();
                if (data.email) peerIds.add(String(data.email).toLowerCase());
            });
        }

        connEl.textContent = peerIds.size;
    } catch (e) {
        connEl.textContent = '0';
    }
});
