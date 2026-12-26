/*
 * eval/lib/certificates.js — certificate-set workload shared by the eval scripts.
 *
 * Mirrors the application's issuance path (services/blockchain/certificates.js):
 * an institution holds ONE CERTIFICATE claim per student identity whose signed
 * data is abi.encode(bytes32[] digests), the salted digests of its certificates
 * and nothing else (see scripts/claims/certificateSet.js). Every life-cycle
 * operation writes a new version of that set with identity.addClaim:
 *
 *   first certificate      new claim, set of 1          (cold slot)
 *   further certificate    rewrite, set grows by one    (warm slot, more data)
 *   correction             rewrite, same size, one digest replaced
 *                          + revokeClaimBySignature(previous version)
 *   revoke one             rewrite without the digest
 *                          + revokeClaimBySignature(previous version)
 *   revoke the last one    removeClaim + revokeClaimBySignature(previous version)
 *
 * Digests are salted exactly as the app salts them (salt = HMAC(K, SHA-256(link)))
 * under a fixed evaluation salt key, so the stored bytes match what the app writes.
 */

const { ethers } = require('hardhat');
const { CLAIM_TOPICS_OBJ } = require('../../scripts/claims/claimTopics');
const {
    certificateDigest,
    deriveSalt,
    encodeCertificateSet,
    unsaltedDigest,
} = require('../../scripts/claims/certificateSet');

const CERTIFICATE_TOPIC = ethers.id(CLAIM_TOPICS_OBJ.CERTIFICATE);
const EVAL_SALT_KEY = ethers.id('eval-institution-salt-key');

/** One certificate, salted as the app salts it. `tag` makes the digest unique. */
function certificateEntry(tag) {
    const reference = `https://university.example/certificates/${tag}`;
    const salt = deriveSalt(EVAL_SALT_KEY, unsaltedDigest(reference));
    return { reference, salt, digest: certificateDigest(reference, salt) };
}

/** `count` distinct entries tagged `${prefix}-0`, `${prefix}-1`, ... */
function certificateEntries(prefix, count) {
    return Array.from({ length: count }, (_, i) => certificateEntry(`${prefix}-${i}`));
}

/** Claim data bytes for a set of entries. */
function setData(entries) {
    return ethers.getBytes(encodeCertificateSet(entries.map(entry => entry.digest)));
}

/** Issuer signature over (identity, topic, data), as scripts/claims/add-claim.js signs. */
async function signSet(signerWallet, identityAddress, data) {
    return signerWallet.signMessage(
        ethers.getBytes(
            ethers.keccak256(
                ethers.AbiCoder.defaultAbiCoder().encode(
                    ['address', 'uint256', 'bytes'],
                    [identityAddress, CERTIFICATE_TOPIC, data]
                )
            )
        )
    );
}

/**
 * Sign and send the issuer's certificate-set claim (a new version) to `subject`.
 * Returns { tx, data, signature } so the caller can later revoke this version.
 * `overrides` is passed to addClaim (nonce, gasLimit, gasPrice, ...).
 */
async function sendCertificateSet(subject, issuerContract, signerWallet, entries, overrides = {}) {
    const data = setData(entries);
    const identityAddress = await subject.getAddress();
    const signature = await signSet(signerWallet, identityAddress, data);
    const tx = await subject
        .connect(signerWallet)
        .addClaim(CERTIFICATE_TOPIC, 1, await issuerContract.getAddress(), signature, data, '', overrides);
    return { tx, data, signature };
}

/** Claim id of `issuerAddress`'s certificate-set claim. */
function certificateClaimId(issuerAddress) {
    return ethers.keccak256(
        ethers.AbiCoder.defaultAbiCoder().encode(['address', 'uint256'], [issuerAddress, CERTIFICATE_TOPIC])
    );
}

module.exports = {
    CERTIFICATE_TOPIC,
    certificateEntry,
    certificateEntries,
    setData,
    signSet,
    sendCertificateSet,
    certificateClaimId,
};
