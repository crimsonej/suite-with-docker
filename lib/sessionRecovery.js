// Self-healing for Signal session desync.
//
// WhatsApp occasionally sends a message type an older Baileys can't decrypt
// (e.g. the newer "sticker with audio"). When that happens the pairwise Signal
// session between this device and that contact can ratchet out of step: every
// later message between them fails to decrypt, so the bot looks alive (it still
// talks to other chats) but goes silent with that one contact — including your
// own phone. Baileys never recovers this on its own.
//
// Baileys surfaces a failed decrypt as a messages.upsert entry with no
// `.message` and messageStubType CIPHERTEXT (2). We count those per contact;
// after a few in a short window we delete that contact's stored session
// file(s) so the next message renegotiates a fresh session. Deleting a session
// file is safe: it only forces a normal re-handshake with that one contact and
// never touches creds.json or the login.

const fs = require('fs-extra');
const path = require('path');

const CIPHERTEXT_STUB = 2;
const FAIL_THRESHOLD = Number(process.env.DECRYPT_FAIL_THRESHOLD) || 3;
const FAIL_WINDOW_MS = Number(process.env.DECRYPT_FAIL_WINDOW_MS) || 60 * 1000;
const RESET_COOLDOWN_MS = Number(process.env.SESSION_RESET_COOLDOWN_MS) || 5 * 60 * 1000;

const _failures = new Map();   // userDigits -> number[] (timestamps)
const _lastReset = new Map();  // userDigits -> timestamp

function isDecryptFailure(msg) {
    return !!msg && !msg.message && msg.messageStubType === CIPHERTEXT_STUB;
}

// The sender whose session is broken. For groups it's the participant; for a
// direct chat it's the chat jid itself.
function senderOf(msg) {
    const k = msg?.key || {};
    const jid = k.participant || msg.participant || k.remoteJid || '';
    return jid;
}

function userDigits(jid) {
    // "250203957407887:3@s.whatsapp.net" / "...@lid" -> "250203957407887"
    return String(jid).split('@')[0].split(':')[0].split('.')[0];
}

async function resetSession(authFolder, user) {
    let removed = 0;
    try {
        const files = await fs.readdir(authFolder);
        // All devices for this user: session-<user>.<device>.json
        const prefix = `session-${user}.`;
        for (const f of files) {
            if (f.startsWith(prefix) && f.endsWith('.json')) {
                await fs.remove(path.join(authFolder, f)).catch(() => {});
                removed++;
            }
        }
    } catch (err) {
        console.error('[RECOVERY] Could not reset session files:', err.message);
    }
    return removed;
}

// Call for every raw upsert message. Returns true if a reset was triggered.
async function handlePossibleDecryptFailure(msg, authFolder) {
    if (!isDecryptFailure(msg)) return false;

    const jid = senderOf(msg);
    const user = userDigits(jid);
    if (!user || jid === 'status@broadcast') return false;

    const now = Date.now();

    // Don't thrash: one reset per contact per cooldown.
    if (now - (_lastReset.get(user) || 0) < RESET_COOLDOWN_MS) return false;

    const hits = (_failures.get(user) || []).filter((t) => now - t < FAIL_WINDOW_MS);
    hits.push(now);
    _failures.set(user, hits);
    if (_failures.size > 2000) _failures.delete(_failures.keys().next().value);

    if (hits.length < FAIL_THRESHOLD) {
        console.warn(`[RECOVERY] Decrypt failure ${hits.length}/${FAIL_THRESHOLD} from ${jid}`);
        return false;
    }

    const removed = await resetSession(authFolder, user);
    _failures.delete(user);
    _lastReset.set(user, now);
    console.warn(`[RECOVERY] Repeated decrypt failures from ${jid} — reset ${removed} session file(s); it will renegotiate on the next message.`);
    return removed > 0;
}

module.exports = { handlePossibleDecryptFailure, isDecryptFailure };
