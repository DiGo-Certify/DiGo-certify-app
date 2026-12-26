import { ethers } from 'ethers';
import { CLAIM_TOPICS_OBJ } from '../../ethereum/scripts/claims/claimTopics';
import {
    certificateDigest,
    certificateToken,
    deriveSalt,
    unsaltedDigest,
} from '../../ethereum/scripts/claims/certificateSet';
import { getCertificateVerifier } from '../contracts';
import { getUserIdentity } from '../identities';
import { findInstitutionByIssuerAddress } from '../institutions';
import { validateCertificate } from '../validation';

jest.mock('../contracts', () => ({
    getCertificateVerifier: jest.fn(),
}));

jest.mock('../identities', () => ({
    getUserIdentity: jest.fn(),
}));

jest.mock('../institutions', () => ({
    findInstitutionByIssuerAddress: jest.fn(),
}));

describe('validateCertificate', () => {
    const userAddress = '0x0000000000000000000000000000000000000001';
    const identityAddress = '0x0000000000000000000000000000000000000002';
    const issuerAddress = '0x0000000000000000000000000000000000000003';
    const link = 'https://university.example/certificates/123';
    const salt = deriveSalt(ethers.id('salt-key'), unsaltedDigest(link));
    const digest = certificateDigest(link, salt);
    const topic = ethers.id(CLAIM_TOPICS_OBJ.CERTIFICATE);

    let certifyingIssuer;

    beforeEach(() => {
        jest.clearAllMocks();
        certifyingIssuer = jest.fn();
        getCertificateVerifier.mockReturnValue({ certifyingIssuer });
        getUserIdentity.mockResolvedValue({ getAddress: jest.fn().mockResolvedValue(identityAddress) });
        findInstitutionByIssuerAddress.mockReturnValue({
            institutionID: 'university',
            address: issuerAddress,
        });
    });

    it('sends only the salted digest of a link carrying its salt to the on-chain verifier', async () => {
        certifyingIssuer.mockResolvedValue(issuerAddress);

        const result = await validateCertificate(userAddress, certificateToken(link, salt));

        expect(certifyingIssuer).toHaveBeenCalledWith(identityAddress, topic, digest);
        expect(result.isValid).toBe(true);
        expect(result.checks).toEqual({ digestMatch: true, onChainVerified: true });
        expect(result.issuer).toEqual({ institutionID: 'university', address: issuerAddress });
        expect(result.certificate).toEqual({ reference: link, salt, digest, kind: 'link' });
    });

    it('accepts the salt as a separate argument (e.g. for a file)', async () => {
        certifyingIssuer.mockResolvedValue(issuerAddress);

        const result = await validateCertificate(userAddress, link, salt);

        expect(certifyingIssuer).toHaveBeenCalledWith(identityAddress, topic, digest);
        expect(result.isValid).toBe(true);
    });

    it('validates a file from its bytes and a separate salt', async () => {
        certifyingIssuer.mockResolvedValue(issuerAddress);
        const base64 = ethers.encodeBase64(ethers.toUtf8Bytes('%PDF-1.7 certificate'));

        await validateCertificate(userAddress, base64, salt, 'file');

        expect(certifyingIssuer).toHaveBeenCalledWith(identityAddress, topic, certificateDigest(base64, salt, 'file'));
    });

    it('rejects the certificate when no accredited issuer lists its digest', async () => {
        certifyingIssuer.mockResolvedValue(ethers.ZeroAddress);

        const result = await validateCertificate(userAddress, certificateToken('https://attacker.example/forged', salt));

        expect(result.isValid).toBe(false);
        expect(result.checks).toEqual({ digestMatch: false, onChainVerified: false });
    });

    it('asks for the salt instead of calling the verifier when it is missing', async () => {
        const result = await validateCertificate(userAddress, link);

        expect(result.isValid).toBe(false);
        expect(result.reason).toMatch('salt is missing');
        expect(certifyingIssuer).not.toHaveBeenCalled();
    });

    it('rejects a request with no certificate without calling the verifier', async () => {
        const result = await validateCertificate(userAddress, '');

        expect(result.isValid).toBe(false);
        expect(certifyingIssuer).not.toHaveBeenCalled();
    });
});
