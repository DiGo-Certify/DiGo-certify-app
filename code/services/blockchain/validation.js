import { CLAIM_TOPICS_OBJ } from '../ethereum/scripts/claims/claimTopics';
import { ethers } from 'ethers';
import { certificateDigest, parseCertificateInput } from '../ethereum/scripts/claims/certificateSet';
import { BlockchainError } from '../errors/ErrorHandler';
import { getCertificateVerifier } from './contracts';
import { getUserIdentity } from './identities';
import { findInstitutionByIssuerAddress } from './institutions';

const failedChecks = {
    digestMatch: false,
    onChainVerified: false,
};

/**
 * Validate a presented certificate for a student.
 *
 * The client only computes the certificate's salted SHA-256 digest, from the
 * certificate and its salt (carried in a link as "#certify-salt=0x...", or given
 * separately for a file). CertificateVerifier.certifyingIssuer then decides
 * on-chain, in one read-only call, whether a currently accredited institution's
 * signed certificate set on the student's identity lists that digest.
 *
 * @param {string} userAddress  the student's wallet
 * @param {string|object} certificateData  link (optionally with its salt) or file contents
 * @param {string|null} salt  the salt, when not carried by the link
 * @param {'link'|'file'} kind  'file' when certificateData is a file's base64
 */
export async function validateCertificate(userAddress, certificateData, salt = null, kind = 'link') {
    try {
        const { reference, salt: certificateSalt } = parseCertificateInput(
            getCertificateReference(certificateData), salt
        );
        if (!reference) {
            return invalidResult('No certificate reference provided');
        }
        if (!certificateSalt) {
            return invalidResult('The certificate salt is missing: use the link with its salt, or enter the salt');
        }

        const identity = await getUserIdentity(userAddress);
        if (!identity) {
            return invalidResult('No identity found for this address');
        }

        const identityAddress = await identity.getAddress();
        const digest = certificateDigest(reference, certificateSalt, kind);
        const issuerAddress = await getCertificateVerifier().certifyingIssuer(
            identityAddress,
            ethers.id(CLAIM_TOPICS_OBJ.CERTIFICATE),
            digest
        );

        if (!issuerAddress || issuerAddress === ethers.ZeroAddress) {
            return invalidResult('No accredited institution certifies this certificate for this identity');
        }

        return {
            isValid: true,
            reason: null,
            // Both checks are decided together, on-chain, by certifyingIssuer.
            checks: {
                digestMatch: true,
                onChainVerified: true,
            },
            issuer: formatIssuer(findInstitutionByIssuerAddress(issuerAddress), issuerAddress),
            certificate: { reference, salt: certificateSalt, digest, kind },
        };
    } catch (error) {
        throw new BlockchainError(`Certificate validation failed: ${error.message}`);
    }
}

function invalidResult(reason) {
    return {
        isValid: false,
        reason,
        checks: { ...failedChecks },
    };
}

function getCertificateReference(certificateData) {
    if (typeof certificateData === 'string') {
        return certificateData;
    }

    return certificateData?.content || certificateData?.certificateLink || certificateData?.uri;
}

function formatIssuer(institution, issuerAddress) {
    if (!institution) {
        return { address: issuerAddress };
    }

    return {
        institutionID: institution.institutionID,
        address: institution.address,
    };
}
