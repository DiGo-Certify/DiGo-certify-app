import { ethers } from 'ethers';
import { CLAIM_TOPICS_OBJ } from '../../ethereum/scripts/claims/claimTopics';
import hash from '../../ethereum/scripts/utils/encryption/hash';
import { getCertificateVerifier } from '../contracts';
import { getUserClaims, getUserIdentity } from '../identities';
import { findInstitutionByIssuerAddress } from '../institutions';
import { validateCertificate } from '../validation';

jest.mock('../contracts', () => ({
    getCertificateVerifier: jest.fn(),
}));

jest.mock('../identities', () => ({
    getUserClaims: jest.fn(),
    getUserIdentity: jest.fn(),
}));

jest.mock('../institutions', () => ({
    findInstitutionByIssuerAddress: jest.fn(),
}));

describe('validateCertificate', () => {
    const userAddress = '0x0000000000000000000000000000000000000001';
    const identityAddress = '0x0000000000000000000000000000000000000002';
    const issuerAddress = '0x0000000000000000000000000000000000000003';
    const certificateReference = 'https://university.example/certificates/123';
    const encodeClaimData = digest => ethers.hexlify(ethers.toUtf8Bytes(JSON.stringify({ certificateDigest: digest })));
    const claimData = encodeClaimData(hash(certificateReference));
    const matchedClaim = {
        issuer: issuerAddress,
        topic: ethers.id(CLAIM_TOPICS_OBJ.CERTIFICATE),
        data: claimData,
        uri: hash(certificateReference),
    };

    let isCertifiedBy;

    beforeEach(() => {
        jest.clearAllMocks();
        isCertifiedBy = jest.fn();
        getCertificateVerifier.mockReturnValue({ isCertifiedBy });
        getUserIdentity.mockResolvedValue({ getAddress: jest.fn().mockResolvedValue(identityAddress) });
        findInstitutionByIssuerAddress.mockReturnValue({
            institutionID: 'university',
            address: issuerAddress,
        });
    });

    it('accepts a digest-matched claim when the on-chain verifier approves it', async () => {
        getUserClaims.mockResolvedValue([matchedClaim]);
        isCertifiedBy.mockResolvedValue(true);

        const result = await validateCertificate(userAddress, certificateReference);

        expect(result.isValid).toBe(true);
        expect(result.checks).toEqual({
            digestMatch: true,
            onChainVerified: true,
        });
        expect(isCertifiedBy).toHaveBeenCalledWith(identityAddress, ethers.id(CLAIM_TOPICS_OBJ.CERTIFICATE), claimData);
    });

    it('rejects a digest mismatch without calling the verifier', async () => {
        getUserClaims.mockResolvedValue([{ ...matchedClaim, data: encodeClaimData(hash('different-reference')) }]);

        const result = await validateCertificate(userAddress, certificateReference);

        expect(result.isValid).toBe(false);
        expect(result.checks).toEqual({
            digestMatch: false,
            onChainVerified: false,
        });
        expect(isCertifiedBy).not.toHaveBeenCalled();
    });

    it('rejects a substituted document whose digest appears only in the unsigned uri', async () => {
        // Attack: keep the issuer's original signed data and signature, rewrite
        // only `uri` to point at a forged document. The signature still verifies
        // on-chain, so the client must not match the claim through `uri`.
        const forgedReference = 'https://attacker.example/forged-certificate';
        getUserClaims.mockResolvedValue([{ ...matchedClaim, uri: hash(forgedReference) }]);
        isCertifiedBy.mockResolvedValue(true);

        const result = await validateCertificate(userAddress, forgedReference);

        expect(result.isValid).toBe(false);
        expect(result.checks).toEqual({
            digestMatch: false,
            onChainVerified: false,
        });
        expect(isCertifiedBy).not.toHaveBeenCalled();
    });

    it('still accepts the original document after the uri has been tampered with', async () => {
        getUserClaims.mockResolvedValue([{ ...matchedClaim, uri: hash('https://attacker.example/forged-certificate') }]);
        isCertifiedBy.mockResolvedValue(true);

        const result = await validateCertificate(userAddress, certificateReference);

        expect(result.isValid).toBe(true);
        expect(result.checks.digestMatch).toBe(true);
    });

    it('rejects the certificate when the on-chain verifier rejects the matched claim', async () => {
        getUserClaims.mockResolvedValue([matchedClaim]);
        isCertifiedBy.mockResolvedValue(false);

        const result = await validateCertificate(userAddress, certificateReference);

        expect(result.isValid).toBe(false);
        expect(result.checks).toEqual({
            digestMatch: true,
            onChainVerified: false,
        });
    });
});
