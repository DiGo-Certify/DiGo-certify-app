import { ethers } from 'ethers';
import { addClaim } from '../../ethereum/scripts/claims/add-claim';
import { CLAIM_TOPICS_OBJ } from '../../ethereum/scripts/claims/claimTopics';
import {
    certificateDigest,
    decodeCertificateSet,
    deriveSalt,
    encodeCertificateSet,
    unsaltedDigest,
} from '../../ethereum/scripts/claims/certificateSet';
import { findCertifiedIdentities } from '../../ethereum/scripts/claims/findCertifiedIdentities';
import { getCertificateVerifier, getClaimIssuerContract, getWalletFromPrivateKey } from '../contracts';
import { getUserIdentity } from '../identities';
import { findInstitutionByIssuerAddress, findInstitutionByWallet, isTrustedIssuerForTopic } from '../institutions';
import { getCurrentSaltKey, getSaltKeys } from '../saltKeys';
import { listStoredCertificates } from '../certificateStore';
import { getCertificatesForWallet, issueCertificate, revokeCertificate } from '../certificates';

jest.mock('../../ethereum/scripts/claims/add-claim', () => ({ addClaim: jest.fn() }));
jest.mock('../../ethereum/scripts/claims/findCertifiedIdentities', () => ({ findCertifiedIdentities: jest.fn() }));
jest.mock('../contracts', () => ({
    getCertificateVerifier: jest.fn(),
    getClaimIssuerContract: jest.fn(),
    getProvider: jest.fn(() => ({})),
    getSigner: jest.fn(() => ({})),
    getTrustedIssuerRegistry: jest.fn(() => ({})),
    getWalletFromPrivateKey: jest.fn(),
}));
jest.mock('../identities', () => ({ getUserIdentity: jest.fn() }));
jest.mock('../institutions', () => ({
    findInstitutionByIssuerAddress: jest.fn(),
    findInstitutionByWallet: jest.fn(),
    isTrustedIssuerForTopic: jest.fn(),
}));
jest.mock('../saltKeys', () => ({ getCurrentSaltKey: jest.fn(), getSaltKeys: jest.fn() }));
jest.mock('../certificateStore', () => ({ listStoredCertificates: jest.fn() }));
jest.mock('../cache', () => ({ invalidateUserCache: jest.fn() }));

const TOPIC = ethers.id(CLAIM_TOPICS_OBJ.CERTIFICATE);
const issuerAddress = '0x00000000000000000000000000000000000000aa';
const studentAddress = '0x00000000000000000000000000000000000000bb';
const signerAddress = '0x00000000000000000000000000000000000000cc';
const OLD_KEY = ethers.id('salt-key-old');
const KEY = ethers.id('salt-key-current');
const OLD_SIGNATURE = '0x1234';

const LINK1 = 'https://university.example/certificates/1';
const LINK2 = 'https://university.example/certificates/2';
const saltFor = (link, key = KEY) => deriveSalt(key, unsaltedDigest(link));
const digestFor = (link, key = KEY) => certificateDigest(link, saltFor(link, key));

// An identity holding this institution's set (or none): getClaim returns
// [topic, scheme, issuer, signature, data, uri].
function makeIdentity(digests, removeClaim) {
    return {
        getClaim: jest.fn().mockResolvedValue(digests
            ? [BigInt(TOPIC), 1n, issuerAddress, OLD_SIGNATURE, encodeCertificateSet(digests), '']
            : [0n, 0n, ethers.ZeroAddress, '0x', '0x', '']),
        keyHasPurpose: jest.fn().mockResolvedValue(true),
        connect: jest.fn(() => ({ removeClaim })),
    };
}

// The digests written by the last addClaim call.
function writtenDigests() {
    const call = addClaim.mock.calls.at(-1);
    expect(call[4]).toBe(CLAIM_TOPICS_OBJ.CERTIFICATE);
    return decodeCertificateSet(call[5]);
}

describe('certificate issuance and revocation with salted digests', () => {
    let removeClaim;
    let revokeClaimBySignature;

    function setUp(digests, { fullClaimIssuer = true, saltKeys = [OLD_KEY, KEY] } = {}) {
        removeClaim = jest.fn().mockResolvedValue({ wait: jest.fn() });
        revokeClaimBySignature = jest.fn().mockResolvedValue({ wait: jest.fn() });
        const identity = makeIdentity(digests, removeClaim);
        getUserIdentity.mockResolvedValue(identity);
        getClaimIssuerContract.mockReturnValue({
            interface: {
                getFunction: jest.fn(name =>
                    (fullClaimIssuer && name === 'revokeClaimBySignature' ? {} : null)),
            },
            connect: jest.fn(() => ({ revokeClaimBySignature })),
        });
        getWalletFromPrivateKey.mockReturnValue({ address: signerAddress });
        isTrustedIssuerForTopic.mockResolvedValue(true);
        findInstitutionByWallet.mockReturnValue({
            institutionID: 'university',
            address: issuerAddress,
            abi: [{}],
            wallet: { privateKey: '0xkey' },
        });
        getSaltKeys.mockResolvedValue(saltKeys);
        getCurrentSaltKey.mockResolvedValue(saltKeys.at(-1) ?? KEY);
        return identity;
    }

    const issuerWallet = { address: signerAddress };
    const issue = overrides => issueCertificate({
        issuerWallet, receiverWalletAddress: studentAddress, certificateReference: LINK2, ...overrides,
    });

    beforeEach(() => jest.clearAllMocks());

    it('writes only the salted digest and returns the salt and link token for the student', async () => {
        setUp(null);
        const result = await issue();

        expect(writtenDigests()).toEqual([digestFor(LINK2)]);
        expect(addClaim.mock.calls[0][7]).toBe(''); // uri unused
        expect(result).toMatchObject({
            digest: digestFor(LINK2),
            salt: saltFor(LINK2),
            unsaltedDigest: unsaltedDigest(LINK2),
            token: `${LINK2}#certify-salt=${saltFor(LINK2)}`,
            alreadyIssued: false,
        });
        expect(revokeClaimBySignature).not.toHaveBeenCalled();
    });

    it('returns no link token for a file', async () => {
        setUp(null);
        expect((await issue({ kind: 'file' })).token).toBeNull();
    });

    it('appends a further certificate from the same institution', async () => {
        setUp([digestFor(LINK1)]);
        await issue();
        expect(writtenDigests()).toEqual([digestFor(LINK1), digestFor(LINK2)]);
    });

    it('re-delivers an already issued certificate without writing, even under an older salt key', async () => {
        setUp([digestFor(LINK2, OLD_KEY)]);
        const result = await issue();

        expect(addClaim).not.toHaveBeenCalled();
        expect(result).toMatchObject({ alreadyIssued: true, salt: saltFor(LINK2, OLD_KEY) });
    });

    it('a correction swaps the old digest for the new one and revokes the previous version', async () => {
        setUp([digestFor(LINK1)]);
        await issue({ replaces: unsaltedDigest(LINK1) });

        expect(writtenDigests()).toEqual([digestFor(LINK2)]);
        expect(revokeClaimBySignature).toHaveBeenCalledWith(OLD_SIGNATURE);
    });

    it('corrects the old certificate when the replacement was already issued under an older salt key', async () => {
        // Given
        const replacement = digestFor(LINK2, OLD_KEY);
        const unrelated = digestFor('https://university.example/certificates/3');
        setUp([digestFor(LINK1), replacement, unrelated]);

        // When
        const result = await issue({ replaces: unsaltedDigest(LINK1) });

        // Then
        expect(writtenDigests()).toEqual([replacement, unrelated]);
        expect(revokeClaimBySignature).toHaveBeenCalledWith(OLD_SIGNATURE);
        expect(result).toMatchObject({ alreadyIssued: false, salt: saltFor(LINK2, OLD_KEY) });
    });

    it('rejects a correction that references the replacement itself', async () => {
        // Given
        setUp([digestFor(LINK2)]);

        // When
        const correction = issue({ replaces: LINK2 });

        // Then
        await expect(correction).rejects.toThrow('The replacement must be different');
        expect(addClaim).not.toHaveBeenCalled();
        expect(revokeClaimBySignature).not.toHaveBeenCalled();
    });

    it('revokes a certificate presented with its salt', async () => {
        setUp([digestFor(LINK1), digestFor(LINK2)]);
        await revokeCertificate({
            issuerWallet, receiverWalletAddress: studentAddress, certificate: `${LINK1}#certify-salt=${saltFor(LINK1)}`,
        });

        expect(writtenDigests()).toEqual([digestFor(LINK2)]);
        expect(revokeClaimBySignature).toHaveBeenCalledWith(OLD_SIGNATURE);
    });

    it('revokes from the unsalted digest alone, under an older salt key', async () => {
        setUp([digestFor(LINK1, OLD_KEY), digestFor(LINK2)]);
        await revokeCertificate({
            issuerWallet, receiverWalletAddress: studentAddress, certificate: unsaltedDigest(LINK1),
        });

        expect(writtenDigests()).toEqual([digestFor(LINK2)]);
    });

    it('revokes from the certificate without its salt, recomputing the salt', async () => {
        setUp([digestFor(LINK1), digestFor(LINK2)]);
        await revokeCertificate({ issuerWallet, receiverWalletAddress: studentAddress, certificate: LINK2 });
        expect(writtenDigests()).toEqual([digestFor(LINK1)]);
    });

    it('finds the holder from the chain when the student is unknown', async () => {
        setUp(null);
        const other = makeIdentity([digestFor('https://university.example/certificates/9')], removeClaim);
        const holder = makeIdentity([digestFor(LINK1)], removeClaim);
        findCertifiedIdentities.mockResolvedValue([other, holder]);

        const result = await revokeCertificate({ issuerWallet, certificate: unsaltedDigest(LINK1) });

        expect(result).toEqual({ revoked: 1 });
        expect(findCertifiedIdentities).toHaveBeenCalledWith(expect.anything(), issuerAddress, expect.anything());
        expect(addClaim).not.toHaveBeenCalled();
        expect(holder.connect).toHaveBeenCalled(); // last certificate -> removeClaim
        expect(removeClaim).toHaveBeenCalledTimes(1);
        expect(revokeClaimBySignature).toHaveBeenCalledWith(OLD_SIGNATURE);
    });

    it('cannot revoke by unsalted digest without the salt key', async () => {
        setUp([digestFor(LINK1)], { saltKeys: [] });
        await expect(revokeCertificate({
            issuerWallet, receiverWalletAddress: studentAddress, certificate: unsaltedDigest(LINK1),
        })).rejects.toThrow('No salt key');
    });

    it('reports a certificate this institution did not issue', async () => {
        setUp([digestFor(LINK1)]);
        await expect(revokeCertificate({
            issuerWallet, receiverWalletAddress: studentAddress, certificate: unsaltedDigest(LINK2),
        })).rejects.toThrow('not found');
    });

    it('issues a file and revokes it from the plain SHA-256 of its bytes', async () => {
        const bytes = ethers.toUtf8Bytes('%PDF-1.7 certificate');
        const base64 = ethers.encodeBase64(bytes);
        setUp(null);
        const issued = await issue({ certificateReference: base64, kind: 'file' });
        expect(issued.unsaltedDigest).toBe(ethers.sha256(bytes).toLowerCase());

        setUp([digestFor(LINK1), issued.digest]);
        await revokeCertificate({
            issuerWallet, receiverWalletAddress: studentAddress, certificate: ethers.sha256(bytes),
        });
        expect(writtenDigests()).toEqual([digestFor(LINK1)]);
    });

    it('revokes an uploaded file presented with its salt', async () => {
        const base64 = ethers.encodeBase64(ethers.toUtf8Bytes('%PDF-1.7 other'));
        setUp(null);
        const issued = await issue({ certificateReference: base64, kind: 'file' });

        setUp([issued.digest, digestFor(LINK1)]);
        await revokeCertificate({
            issuerWallet, receiverWalletAddress: studentAddress, certificate: base64, salt: issued.salt, kind: 'file',
        });
        expect(writtenDigests()).toEqual([digestFor(LINK1)]);
    });

    it('skips signature revocation for an identity-proxy institution', async () => {
        setUp([digestFor(LINK1), digestFor(LINK2)], { fullClaimIssuer: false });
        await revokeCertificate({ issuerWallet, receiverWalletAddress: studentAddress, certificate: LINK1 });

        expect(writtenDigests()).toEqual([digestFor(LINK2)]);
        expect(revokeClaimBySignature).not.toHaveBeenCalled();
    });
});

describe('getCertificatesForWallet', () => {
    beforeEach(() => jest.clearAllMocks());

    it('lists the certificates kept on the device, each checked on-chain', async () => {
        listStoredCertificates.mockResolvedValue([
            { digest: digestFor(LINK1), reference: LINK1, name: 'MSc' },
            { digest: digestFor(LINK2), reference: LINK2, name: 'BSc' },
        ]);
        getUserIdentity.mockResolvedValue({ getAddress: jest.fn().mockResolvedValue('0xidentity') });
        const certifyingIssuer = jest.fn(async (_, __, digest) =>
            (digest === digestFor(LINK1) ? issuerAddress : ethers.ZeroAddress));
        getCertificateVerifier.mockReturnValue({ certifyingIssuer });
        findInstitutionByIssuerAddress.mockReturnValue({ institutionID: 'university' });

        const certificates = await getCertificatesForWallet(studentAddress);

        expect(certificates.map(c => [c.title, c.valid, c.status])).toEqual([
            ['MSc', true, 'Valid'],
            ['BSc', false, 'Not valid'],
        ]);
        expect(certificates[0].issuer).toBe('Institution #university');
    });
});
