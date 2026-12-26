import { ethers } from 'ethers';
import * as SecureStore from 'expo-secure-store';

/**
 * The institution's salt key K (see scripts/claims/certificateSet.js):
 * salt = HMAC-SHA256(K, SHA-256(certificate)).
 *
 * K is a secret kept in the device's secure storage, separate from (and not
 * derived from) the institution's signing key, so that rotating a compromised
 * signing key does not change any salt. Keys are versioned: rotation appends a
 * new key used for new certificates, and older keys are kept so that
 * certificates salted under them can still be re-issued or revoked from their
 * unsalted digest.
 *
 * Whoever holds K can recompute the on-chain digest of any certificate it can
 * guess, so K must be protected; but it should also be backed up apart from the
 * institution's other data (exportSaltKeys), since losing it removes the
 * ability to revoke individual certificates by unsalted digest.
 */

const storageKey = institutionAddress => `institution_salt_keys_${institutionAddress.toLowerCase()}`;

/** All salt keys of the institution, oldest first. */
export async function getSaltKeys(institutionAddress) {
    const stored = await SecureStore.getItemAsync(storageKey(institutionAddress));
    return stored ? JSON.parse(stored) : [];
}

async function setSaltKeys(institutionAddress, keys) {
    await SecureStore.setItemAsync(storageKey(institutionAddress), JSON.stringify(keys));
}

/** The current salt key, created on first use. */
export async function getCurrentSaltKey(institutionAddress) {
    const keys = await getSaltKeys(institutionAddress);
    if (keys.length) return keys[keys.length - 1];

    const key = ethers.hexlify(ethers.randomBytes(32));
    await setSaltKeys(institutionAddress, [key]);
    return key;
}

/** Start a new salt key for future certificates; older keys are kept. */
export async function rotateSaltKey(institutionAddress) {
    const keys = await getSaltKeys(institutionAddress);
    const key = ethers.hexlify(ethers.randomBytes(32));
    await setSaltKeys(institutionAddress, [...keys, key]);
    return key;
}

/** Export all salt keys for an off-device backup. */
export async function exportSaltKeys(institutionAddress) {
    return JSON.stringify({ institution: institutionAddress, keys: await getSaltKeys(institutionAddress) });
}

/** Restore salt keys from a backup made with exportSaltKeys. */
export async function importSaltKeys(institutionAddress, backup) {
    const { institution, keys } = JSON.parse(backup);
    if (institution?.toLowerCase() !== institutionAddress.toLowerCase()) {
        throw new Error('This backup belongs to a different institution');
    }
    const current = await getSaltKeys(institutionAddress);
    await setSaltKeys(institutionAddress, [...new Set([...keys, ...current])]);
}
