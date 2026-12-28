import { ethers } from 'ethers';
import { addClaim } from '../ethereum/scripts/claims/add-claim';
import { CLAIM_TOPICS_OBJ } from '../ethereum/scripts/claims/claimTopics';
import {
    candidateDigests,
    certificateToken,
    decodeCertificateSet,
    deriveSalt,
    encodeCertificateSet,
    isDigest,
    parseCertificateInput,
    saltedDigest,
    unsaltedDigest,
} from '../ethereum/scripts/claims/certificateSet';
import { findCertifiedIdentities } from '../ethereum/scripts/claims/findCertifiedIdentities';
import { BlockchainError } from '../errors/ErrorHandler';
import {
    getCertificateVerifier,
    getClaimIssuerContract,
    getProvider,
    getSigner,
    getTrustedIssuerRegistry,
    getWalletFromPrivateKey,
} from './contracts';
import { getUserIdentity } from './identities';
import { findInstitutionByIssuerAddress, findInstitutionByWallet, isTrustedIssuerForTopic } from './institutions';
import { getCurrentSaltKey, getSaltKeys } from './saltKeys';
import { listStoredCertificates } from './certificateStore';
import { invalidateUserCache } from './cache';

const CERTIFICATE_TOPIC = ethers.id(CLAIM_TOPICS_OBJ.CERTIFICATE);

/**
 * Issue a certificate to a student.
 *
 * Only the certificate's salted digest goes on-chain, appended to the
 * institution's certificate set on the student's identity. The salt is derived
 * from the certificate with the institution's salt key, so issuing a certificate
 * that is already on-chain writes nothing and returns its salt again: this is
 * how an institution re-delivers a certificate a student has lost.
 *
 * `kind` is 'link' or 'file' (certificateReference is then the file's base64).
 *
 * `replaces` (optional) identifies a certificate this one corrects: its link
 * (with or without its salt) or its unsalted digest; the old digest is swapped
 * for the new one in a single write, and the previous version of the set is
 * revoked.
 *
 * @returns {{ digest, salt, unsaltedDigest, token, alreadyIssued }} the salt
 *   (and, for a link, the token: the link with its salt) must reach the student.
 */
export async function issueCertificate({
    issuerWallet,
    receiverWalletAddress,
    certificateReference,
    kind = 'link',
    replaces = null,
}) {
    try {
        const institution = getIssuingInstitution(issuerWallet);

        if (!certificateReference) {
            throw new BlockchainError('Certificate reference is required');
        }

        const identity = await getUserIdentity(receiverWalletAddress);
        if (!identity) {
            throw new BlockchainError('Student identity not found');
        }

        const claimIssuerWallet = getWalletFromPrivateKey(institution.wallet.privateKey);
        await assertIssuerCanWriteCertificate(identity, institution, claimIssuerWallet.address);

        const current = await readCertificateSet(identity, institution.address);
        const d = unsaltedDigest(certificateReference, kind);
        const describe = salt => ({
            digest: saltedDigest(salt, d),
            salt,
            unsaltedDigest: d,
            token: kind === 'link' ? certificateToken(certificateReference, salt) : null,
        });

        const saltKeys = await getSaltKeys(institution.address);
        const existingSalt = saltKeys.map(key => deriveSalt(key, d))
            .find(salt => current.digests.includes(saltedDigest(salt, d)));

        if (existingSalt && !replaces) {
            // Already issued (under any of the institution's salt keys): re-deliver.
            return { ...describe(existingSalt), alreadyIssued: true };
        }

        const salt = existingSalt ?? deriveSalt(await getCurrentSaltKey(institution.address), d);
        const issued = describe(salt);
        let digests = [...current.digests, issued.digest];

        if (replaces) {
            const candidates = await targetDigests(institution, replaces);
            const old = current.digests.find(digest => candidates.includes(digest));
            if (!old) {
                throw new BlockchainError('The certificate to correct was not found on this student identity');
            }
            if (old === issued.digest) {
                throw new BlockchainError('The replacement must be different from the certificate being corrected');
            }
            digests = existingSalt
                ? current.digests.filter(digest => digest !== old)
                : current.digests.map(digest => (digest === old ? issued.digest : digest));
        }

        await writeCertificateSet(identity, institution, claimIssuerWallet, digests);

        // A correction drops the old digest: revoke the previous version of the
        // set so that it cannot be replayed onto the identity.
        if (replaces) {
            await revokePreviousVersion(institution, claimIssuerWallet, current.signature);
        }

        invalidateUserCache(receiverWalletAddress);
        return { ...issued, alreadyIssued: false };
    } catch (error) {
        if (error instanceof BlockchainError) throw error;
        throw new BlockchainError(`Failed to issue certificate: ${error.message}`);
    }
}

/**
 * Revoke one certificate the institution issued.
 *
 * `certificate` may be:
 *  - the certificate with its salt (a link carrying "#certify-salt=0x...", or a
 *    link / file with `salt`; for a file, pass kind 'file' and its base64);
 *  - the certificate without its salt: the salt is recomputed with the
 *    institution's salt keys;
 *  - only its unsalted digest SHA-256(certificate) as 0x-hex: likewise.
 *
 * Without `receiverWalletAddress`, every identity the institution ever
 * certified is searched, from the chain's ClaimAdded events, so a certificate
 * can be revoked even when the institution no longer knows who holds it.
 *
 * The institution's set is rewritten without the certificate (or removed when
 * it becomes empty), and the previous version's signature is revoked so it
 * cannot be replayed.
 */
export async function revokeCertificate({
    issuerWallet,
    receiverWalletAddress = null,
    certificate,
    salt = null,
    kind = 'link',
}) {
    try {
        const institution = getIssuingInstitution(issuerWallet);
        const claimIssuerWallet = getWalletFromPrivateKey(institution.wallet.privateKey);
        const candidates = await targetDigests(institution, certificate, salt, kind);

        let holders;
        if (receiverWalletAddress) {
            const identity = await getUserIdentity(receiverWalletAddress);
            if (!identity) throw new BlockchainError('Student identity not found');
            holders = [identity];
        } else {
            holders = await findCertifiedIdentities(getProvider(), institution.address, getSigner());
        }

        let revoked = 0;
        for (const identity of holders) {
            const current = await readCertificateSet(identity, institution.address);
            const remaining = current.digests.filter(digest => !candidates.includes(digest));
            if (remaining.length === current.digests.length) continue;

            if (remaining.length === 0) {
                const tx = await identity.connect(claimIssuerWallet).removeClaim(current.claimId);
                await tx.wait();
            } else {
                await writeCertificateSet(identity, institution, claimIssuerWallet, remaining);
            }
            await revokePreviousVersion(institution, claimIssuerWallet, current.signature);
            revoked++;
        }

        if (revoked === 0) {
            throw new BlockchainError('Certificate not found among those this institution issued');
        }
        if (receiverWalletAddress) invalidateUserCache(receiverWalletAddress);
        return { revoked };
    } catch (error) {
        if (error instanceof BlockchainError) throw error;
        throw new BlockchainError(`Failed to revoke certificate: ${error.message}`);
    }
}

/**
 * The student's certificates: those kept on this device, each checked on-chain.
 * A certificate is valid while an accredited institution's signed set on the
 * student's identity lists its salted digest.
 */
export async function getCertificatesForWallet(walletAddress) {
    try {
        const stored = await listStoredCertificates(walletAddress);
        if (stored.length === 0) return [];

        const identity = await getUserIdentity(walletAddress);
        const identityAddress = identity ? await identity.getAddress() : null;
        const verifier = getCertificateVerifier();

        return Promise.all(stored.map(async certificate => {
            const issuerAddress = identityAddress
                ? await verifier.certifyingIssuer(identityAddress, CERTIFICATE_TOPIC, certificate.digest)
                : ethers.ZeroAddress;
            const valid = issuerAddress !== ethers.ZeroAddress;
            const institution = valid ? findInstitutionByIssuerAddress(issuerAddress) : null;
            return {
                ...certificate,
                title: certificate.name || certificate.reference?.slice(0, 60) || 'Certificate',
                issuer: institution ? `Institution #${institution.institutionID}` : certificate.issuer || null,
                valid,
                status: valid ? 'Valid' : 'Not valid',
            };
        }));
    } catch (error) {
        throw new BlockchainError(`Failed to get certificates: ${error.message}`);
    }
}

// Salted digests a revocation or correction target may correspond to.
async function targetDigests(institution, certificate, salt = null, kind = 'link') {
    if (!certificate) {
        throw new BlockchainError('Provide the certificate, or its unsalted digest');
    }
    const asDigest = kind === 'link' && isDigest(certificate);
    const parsed = asDigest ? { reference: certificate, salt: null } : parseCertificateInput(certificate, salt);
    if (parsed.salt) {
        return [saltedDigest(parsed.salt, unsaltedDigest(parsed.reference, kind))];
    }

    const saltKeys = await getSaltKeys(institution.address);
    if (saltKeys.length === 0) {
        throw new BlockchainError(
            'No salt key for this institution on this device: provide the certificate with its salt, or restore the salt key backup'
        );
    }
    const d = asDigest ? certificate.trim().toLowerCase() : unsaltedDigest(parsed.reference, kind);
    return candidateDigests(d, saltKeys);
}

function certificateClaimId(issuerAddress) {
    return ethers.keccak256(
        ethers.AbiCoder.defaultAbiCoder().encode(['address', 'uint256'], [issuerAddress, CERTIFICATE_TOPIC])
    );
}

// The institution's current certificate-set claim on the identity.
async function readCertificateSet(identity, issuerAddress) {
    const claimId = certificateClaimId(issuerAddress);
    const claim = await identity.getClaim(claimId);
    const exists = BigInt(claim[0]) === BigInt(CERTIFICATE_TOPIC);

    return {
        claimId,
        signature: exists ? claim[3] : null,
        digests: exists ? decodeCertificateSet(claim[4]) : [],
    };
}

async function writeCertificateSet(identity, institution, claimIssuerWallet, digests) {
    await addClaim(
        getTrustedIssuerRegistry(),
        identity,
        getClaimIssuerContract(institution),
        claimIssuerWallet,
        CLAIM_TOPICS_OBJ.CERTIFICATE,
        ethers.getBytes(encodeCertificateSet(digests)),
        1,
        '',
        undefined,
        { checkRevocation: true }
    );
}

// Revoke the signature of the set version being replaced. Only a full
// ClaimIssuer supports this; an identity-proxy institution has no
// revoked-signature set, so an older version stays replayable (a documented
// limitation of that onboarding path).
async function revokePreviousVersion(institution, claimIssuerWallet, signature) {
    if (!signature) return;

    const claimIssuer = getClaimIssuerContract(institution);
    if (!claimIssuer.interface.getFunction('revokeClaimBySignature')) return;

    const tx = await claimIssuer.connect(claimIssuerWallet).revokeClaimBySignature(signature);
    await tx.wait();
}

function getIssuingInstitution(issuerWallet) {
    const institution = findInstitutionByWallet(issuerWallet?.address);

    if (!institution?.wallet?.privateKey) {
        throw new BlockchainError('Connected wallet is not an accredited institution');
    }

    if (!institution.address || !institution.abi?.length) {
        throw new BlockchainError(
            'Institution ClaimIssuer is not deployed in the current app config. Run ./install.sh --local, then reload the app.'
        );
    }

    return institution;
}

async function assertIssuerCanWriteCertificate(identity, institution, claimSignerAddress) {
    const claimKey = ethers.keccak256(
        ethers.AbiCoder.defaultAbiCoder().encode(['address'], [claimSignerAddress])
    );
    const issuerAuthorizedOnIdentity = await identity.keyHasPurpose(claimKey, 3);

    if (!issuerAuthorizedOnIdentity) {
        throw new BlockchainError(
            'Student identity has not authorized this institution yet. Log in as the student and activate the identity from Home with the student private key.'
        );
    }

    const canIssueCertificates = await isTrustedIssuerForTopic(
        institution.address,
        CLAIM_TOPICS_OBJ.CERTIFICATE
    );
    if (!canIssueCertificates) {
        throw new BlockchainError('Institution is not accredited to issue certificate claims');
    }
}
