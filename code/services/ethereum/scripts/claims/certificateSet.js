const { ethers } = require('ethers');
const hash = require('../utils/encryption/hash');

/**
 * Certificate-set claims and salted certificate digests.
 *
 * ON-CHAIN. Each institution holds a single CERTIFICATE claim per student
 * identity (OnchainID keys claims by keccak256(issuer, topic)). Its signed data
 * is only the list of salted digests of the certificates that institution
 * issued to the student:
 *
 *   data = abi.encode(bytes32[] digests)
 *
 * No personal data, metadata or ciphertext is stored on-chain. The verifier
 * (CertificateVerifier.certifyingIssuer) matches a presented digest against
 * this signed list.
 *
 * SALTING. A certificate is a reference: a link, or a file (whose contents the
 * app handles as base64).
 *
 *   d      = SHA-256(link text)  or  SHA-256(file bytes)    unsalted digest
 *   salt   = HMAC-SHA256(K, d)               K: the institution's salt key
 *   digest = SHA-256(salt || d)              what goes on-chain
 *
 * The student receives the certificate together with its salt (for a link, as
 * a "#certify-salt=0x..." fragment; see certificateToken). Without the salt, a
 * guessable reference cannot be tested against the chain. Because the salt is
 * derived from d with K, the institution never stores salts: from an unsalted
 * digest alone it can recompute the on-chain digest, to re-issue a lost
 * certificate or to revoke one, as long as it still holds K. For a file, d is
 * the standard SHA-256 of its bytes (what `sha256sum file` prints), so an
 * institution can compute it from an archived copy with any tool.
 */

const SET_TYPES = ['bytes32[]'];
const SALT_FRAGMENT = '#certify-salt=';
const HEX32 = /^0x[0-9a-fA-F]{64}$/;

/** True if `value` is a 0x-prefixed 32-byte hex string. */
function isDigest(value) {
    return typeof value === 'string' && HEX32.test(value.trim());
}

/**
 * d, as 0x-prefixed lowercase hex: SHA-256 of a link's text (kind 'link'), or
 * of a file's bytes given as base64 (kind 'file').
 */
function unsaltedDigest(reference, kind = 'link') {
    if (kind === 'file') {
        return ethers.sha256(ethers.decodeBase64(reference)).toLowerCase();
    }
    return hash(reference).toLowerCase(); // hash() returns 0x-prefixed hex
}

/** salt = HMAC-SHA256(K, d). */
function deriveSalt(saltKey, digest) {
    return ethers.computeHmac('sha256', ethers.getBytes(saltKey), ethers.getBytes(digest)).toLowerCase();
}

/** SHA-256(salt || d): the digest stored on-chain. */
function saltedDigest(salt, digest) {
    return ethers.sha256(ethers.concat([salt, digest])).toLowerCase();
}

/** On-chain digest of a certificate (link, or base64 file) with its salt. */
function certificateDigest(reference, salt, kind = 'link') {
    return saltedDigest(salt, unsaltedDigest(reference, kind));
}

/**
 * Salted digest for an unsalted digest under each of the institution's salt
 * keys (all versions, since K may have been rotated after issuance).
 */
function candidateDigests(digest, saltKeys) {
    return saltKeys.map(key => saltedDigest(deriveSalt(key, digest), digest));
}

/** A link with its salt attached, as handed to the student. */
function certificateToken(link, salt) {
    return `${link}${SALT_FRAGMENT}${salt}`;
}

/**
 * Split what a holder presents into { reference, salt }. A link may carry its
 * salt as a "#certify-salt=0x..." fragment; otherwise the salt comes from the
 * separate `salt` argument (e.g. for a file). Returns salt null if none.
 */
function parseCertificateInput(input, salt = null) {
    const text = typeof input === 'string' ? input : '';
    const at = text.lastIndexOf(SALT_FRAGMENT);
    if (at !== -1) {
        const fragmentSalt = text.slice(at + SALT_FRAGMENT.length).trim();
        if (isDigest(fragmentSalt)) {
            return { reference: text.slice(0, at), salt: fragmentSalt.toLowerCase() };
        }
    }
    const explicit = typeof salt === 'string' && isDigest(salt) ? salt.trim().toLowerCase() : null;
    return { reference: text, salt: explicit };
}

/**
 * @param {string[]} digests salted certificate digests
 * @returns {string} ABI-encoded claim data (0x-prefixed hex)
 */
function encodeCertificateSet(digests) {
    return ethers.AbiCoder.defaultAbiCoder().encode(SET_TYPES, [digests]);
}

/**
 * Decode claim data into its digests (lowercase hex). Returns [] for empty or
 * malformed data, mirroring the verifier, which treats such a claim as
 * certifying nothing.
 */
function decodeCertificateSet(data) {
    try {
        if (!data || ethers.dataLength(data) === 0) return [];
        const [digests] = ethers.AbiCoder.defaultAbiCoder().decode(SET_TYPES, data);
        return digests.map(digest => digest.toLowerCase());
    } catch {
        return [];
    }
}

module.exports = {
    SALT_FRAGMENT,
    isDigest,
    unsaltedDigest,
    deriveSalt,
    saltedDigest,
    certificateDigest,
    candidateDigests,
    certificateToken,
    parseCertificateInput,
    encodeCertificateSet,
    decodeCertificateSet,
};
