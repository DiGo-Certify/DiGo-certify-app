import { ethers } from 'ethers';
import {
    candidateDigests,
    certificateDigest,
    certificateToken,
    decodeCertificateSet,
    deriveSalt,
    encodeCertificateSet,
    parseCertificateInput,
    saltedDigest,
    unsaltedDigest,
} from '../../ethereum/scripts/claims/certificateSet';

const LINK = 'https://university.example/certificates/123';
const K1 = ethers.id('salt-key-1');
const K2 = ethers.id('salt-key-2');

describe('salted certificate digests', () => {
    it('derives the same salt from the same certificate and key, and a different one per key', () => {
        const d = unsaltedDigest(LINK);
        expect(deriveSalt(K1, d)).toBe(deriveSalt(K1, d));
        expect(deriveSalt(K1, d)).not.toBe(deriveSalt(K2, d));
        expect(deriveSalt(K1, d)).toMatch(/^0x[0-9a-f]{64}$/);
    });

    it('computes the on-chain digest as SHA-256(salt || SHA-256(certificate))', () => {
        const salt = deriveSalt(K1, unsaltedDigest(LINK));
        const expected = ethers.sha256(ethers.concat([salt, ethers.sha256(ethers.toUtf8Bytes(LINK))]));
        expect(certificateDigest(LINK, salt)).toBe(expected.toLowerCase());
    });

    it('lets the institution recompute the on-chain digest from the unsalted digest under every key', () => {
        const d = unsaltedDigest(LINK);
        const issuedUnderK1 = certificateDigest(LINK, deriveSalt(K1, d));
        expect(candidateDigests(d, [K1, K2])).toContain(issuedUnderK1);
        expect(candidateDigests(d, [K2])).not.toContain(issuedUnderK1);
    });

    it('carries the salt in a link token and parses it back', () => {
        const salt = deriveSalt(K1, unsaltedDigest(LINK));
        const token = certificateToken(LINK, salt);
        expect(token).toBe(`${LINK}#certify-salt=${salt}`);
        expect(parseCertificateInput(token)).toEqual({ reference: LINK, salt });
    });

    it('takes the salt from a separate field when the input carries none (e.g. a file)', () => {
        const salt = saltedDigest(K1, K2); // any 32-byte value
        expect(parseCertificateInput('base64-file-contents', salt)).toEqual({ reference: 'base64-file-contents', salt });
        expect(parseCertificateInput(LINK)).toEqual({ reference: LINK, salt: null });
        expect(parseCertificateInput(LINK, 'not-a-salt')).toEqual({ reference: LINK, salt: null });
    });

    it('hashes a file by its bytes, as sha256sum does, not by its base64 text', () => {
        const bytes = ethers.toUtf8Bytes('%PDF-1.7 certificate');
        const base64 = ethers.encodeBase64(bytes);
        expect(unsaltedDigest(base64, 'file')).toBe(ethers.sha256(bytes).toLowerCase());
        expect(unsaltedDigest(base64, 'file')).not.toBe(unsaltedDigest(base64));
    });

    it('stores only the digests in the claim data', () => {
        const digests = [unsaltedDigest('a'), unsaltedDigest('b')];
        const data = encodeCertificateSet(digests);
        expect(decodeCertificateSet(data)).toEqual(digests);
        expect(ethers.dataLength(data)).toBe(32 * 4);
        expect(decodeCertificateSet(ethers.hexlify(ethers.toUtf8Bytes('garbage')))).toEqual([]);
    });
});
