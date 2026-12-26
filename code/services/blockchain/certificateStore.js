import AsyncStorage from '@react-native-async-storage/async-storage';

/**
 * The student's certificates, kept on the device.
 *
 * Nothing about a certificate's content is stored on-chain (only its salted
 * digest), so the student's copy of each certificate lives here: the link or
 * the file contents, and its salt. The chain decides whether each one is still
 * valid. If the device is lost, the student obtains the certificates again from
 * the institution (e.g. in their personal academic area).
 *
 * One storage entry per certificate plus an index per wallet, so a large file
 * does not share an entry with the others.
 *
 * Entry: { id, kind: 'link' | 'file', reference, name, salt, digest, issuer, addedAt }
 *   id/digest  salted digest (unique per certificate)
 *   reference  the link, or the file's contents (base64)
 */

const indexKey = wallet => `certificates_${wallet.toLowerCase()}`;
const entryKey = (wallet, id) => `certificate_${wallet.toLowerCase()}_${id}`;

async function readIndex(wallet) {
    const stored = await AsyncStorage.getItem(indexKey(wallet));
    return stored ? JSON.parse(stored) : [];
}

export async function listStoredCertificates(wallet) {
    const ids = await readIndex(wallet);
    const entries = await Promise.all(ids.map(id => AsyncStorage.getItem(entryKey(wallet, id))));
    return entries.filter(Boolean).map(entry => JSON.parse(entry));
}

export async function saveCertificate(wallet, certificate) {
    const entry = { ...certificate, id: certificate.digest, addedAt: certificate.addedAt || new Date().toISOString() };
    await AsyncStorage.setItem(entryKey(wallet, entry.id), JSON.stringify(entry));
    const ids = await readIndex(wallet);
    if (!ids.includes(entry.id)) {
        await AsyncStorage.setItem(indexKey(wallet), JSON.stringify([...ids, entry.id]));
    }
    return entry;
}

export async function removeStoredCertificate(wallet, id) {
    await AsyncStorage.removeItem(entryKey(wallet, id));
    const ids = await readIndex(wallet);
    await AsyncStorage.setItem(indexKey(wallet), JSON.stringify(ids.filter(other => other !== id)));
}
