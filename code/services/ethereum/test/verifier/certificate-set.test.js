/*
 * Certificate-set claims verified on-chain (CertificateVerifier.isCertificateValid).
 *
 * Each institution holds one CERTIFICATE claim per student identity whose
 * signed data lists the salted SHA-256 digests of every certificate it issued
 * to that student, and nothing else. The verifier receives the digest of the presented document and
 * matches it against that signed list on-chain, so the document-to-claim
 * binding does not depend on the client.
 *
 * Run:  npx hardhat test test/verifier/certificate-set.test.js
 */

const { ethers } = require('hardhat');
const { expect } = require('chai');
const { loadFixture } = require('@nomicfoundation/hardhat-network-helpers');
const {
    contracts: { ClaimIssuer },
} = require('@onchain-id/solidity');

const { deployFullTREXSuiteFixture } = require('../fixtures');
const { deployIssuerIdentity } = require('../../scripts/claimIssuer/deploy-issuer-identity');
const { deployClaimIssuer } = require('../../scripts/claimIssuer/deploy-claim-issuer');
const { deployIdentity } = require('../../scripts/identities/deploy-identity');
const { addKeyToIdentity } = require('../../scripts/claimIssuer/addKeyToIdentity');
const { addClaim } = require('../../scripts/claims/add-claim');
const { CLAIM_TOPICS, CLAIM_TOPICS_OBJ } = require('../../scripts/claims/claimTopics');
const {
    certificateDigest,
    deriveSalt,
    unsaltedDigest,
    encodeCertificateSet,
    decodeCertificateSet,
} = require('../../scripts/claims/certificateSet');

const SIGN_CLAIM_PURPOSE = 3;
const ECDSA_KEY_TYPE = 1;
const TOPIC = BigInt(ethers.id(CLAIM_TOPICS_OBJ.CERTIFICATE));
const ALL_TOPICS = CLAIM_TOPICS.map(topic => ethers.id(topic));

// Salted digests, as the app computes them (salt = HMAC(K, SHA-256(reference))).
const SALT_KEY = ethers.id('institution-salt-key');
const salted = reference => certificateDigest(reference, deriveSalt(SALT_KEY, unsaltedDigest(reference)));
const D1 = salted('https://university.example/certificates/msc-1');
const D2 = salted('https://university.example/certificates/bsc-2');
const FORGED = salted('https://attacker.example/forged-certificate');

function claimIdOf(issuerAddress) {
    return ethers.keccak256(
        ethers.AbiCoder.defaultAbiCoder().encode(['address', 'uint256'], [issuerAddress, TOPIC])
    );
}

async function signClaim(signerWallet, identityAddress, data) {
    return signerWallet.signMessage(
        ethers.getBytes(
            ethers.keccak256(
                ethers.AbiCoder.defaultAbiCoder().encode(
                    ['address', 'uint256', 'bytes'],
                    [identityAddress, TOPIC, data]
                )
            )
        )
    );
}

// Write (or rewrite) the issuer's certificate-set claim on the subject.
async function writeSet(subject, issuerWallet, issuerAddress, digests, uri = '') {
    const data = encodeCertificateSet(digests);
    const signature = await signClaim(issuerWallet, await subject.getAddress(), data);
    await (await subject.connect(issuerWallet).addClaim(TOPIC, 1, issuerAddress, signature, data, uri)).wait();
    return { data, signature };
}

// One accredited institution and one student that authorises it.
// `kind` selects how the institution is onboarded: 'claimIssuer' (full
// ClaimIssuer contract, supports revokeClaimBySignature) or 'proxy' (the
// lightweight identity proxy, which does not).
async function setup(kind = 'claimIssuer') {
    const { deployerWallet, trustedIssuersRegistry, identityFactory } =
        await loadFixture(deployFullTREXSuiteFixture);
    const [aliceWallet, , issuerWallet] = await ethers.getSigners();

    const { claimIssuerContract: issuer } = kind === 'proxy'
        ? await deployIssuerIdentity(trustedIssuersRegistry, identityFactory, issuerWallet, deployerWallet)
        : await deployClaimIssuer(trustedIssuersRegistry, issuerWallet, deployerWallet);

    const alice = await deployIdentity(identityFactory, aliceWallet.address, `alice-set-${kind}`, deployerWallet);
    await addKeyToIdentity(alice, aliceWallet, issuerWallet, SIGN_CLAIM_PURPOSE, ECDSA_KEY_TYPE);

    const verifier = await ethers.deployContract(
        'CertificateVerifier', [await trustedIssuersRegistry.getAddress()], deployerWallet
    );

    return {
        deployerWallet, trustedIssuersRegistry, identityFactory, verifier,
        aliceWallet, alice, aliceAddress: await alice.getAddress(),
        issuerWallet, issuer, issuerAddress: await issuer.getAddress(),
    };
}

describe('Certificate-set claims — on-chain digest verification', () => {
    it('encodes and decodes a certificate set (client helper round trip)', async () => {
        const data = encodeCertificateSet([D1, D2]);
        expect(decodeCertificateSet(data)).to.deep.equal([D1, D2]);
        // Only the digests are stored: 32-byte offset + length + one word each.
        expect(ethers.dataLength(data)).to.equal(32 * 4);
        expect(decodeCertificateSet(ethers.toUtf8Bytes('not a set'))).to.deep.equal([]);
    });

    it('verifies several certificates from the same institution independently', async () => {
        const { verifier, alice, aliceAddress, issuerWallet, issuerAddress } = await setup();
        await writeSet(alice, issuerWallet, issuerAddress, [D1, D2]);

        expect(await verifier.isCertificateValid(aliceAddress, TOPIC, D1)).to.equal(true);
        expect(await verifier.isCertificateValid(aliceAddress, TOPIC, D2)).to.equal(true);
        expect(await verifier.certifyingIssuer(aliceAddress, TOPIC, D2)).to.equal(issuerAddress);
    });

    it('rejects a digest the institution did not sign', async () => {
        const { verifier, alice, aliceAddress, issuerWallet, issuerAddress } = await setup();
        await writeSet(alice, issuerWallet, issuerAddress, [D1]);

        expect(await verifier.isCertificateValid(aliceAddress, TOPIC, D2)).to.equal(false);
        expect(await verifier.certifyingIssuer(aliceAddress, TOPIC, D2)).to.equal(ethers.ZeroAddress);
    });

    it('rejects a substituted document whose digest appears only in the unsigned uri', async () => {
        const { verifier, alice, aliceWallet, aliceAddress, issuerWallet, issuerAddress } = await setup();
        const { data, signature } = await writeSet(alice, issuerWallet, issuerAddress, [D1]);

        // The student (a claim-key holder on their own identity) re-adds the
        // issuer's signed data and signature, rewriting only `uri`.
        await (await alice.connect(aliceWallet).addClaim(TOPIC, 1, issuerAddress, signature, data, FORGED)).wait();
        expect((await alice.getClaim(claimIdOf(issuerAddress))).uri).to.equal(FORGED);

        expect(await verifier.isCertificateValid(aliceAddress, TOPIC, FORGED)).to.equal(false);
        expect(await verifier.isCertificateValid(aliceAddress, TOPIC, D1)).to.equal(true);
    });

    it('revokes one certificate by rewriting the set without its digest', async () => {
        const { verifier, alice, aliceAddress, issuerWallet, issuerAddress } = await setup();
        await writeSet(alice, issuerWallet, issuerAddress, [D1, D2]);
        await writeSet(alice, issuerWallet, issuerAddress, [D2]);

        expect(await verifier.isCertificateValid(aliceAddress, TOPIC, D1)).to.equal(false);
        expect(await verifier.isCertificateValid(aliceAddress, TOPIC, D2)).to.equal(true);
    });

    it('blocks replay of an older set once its signature is revoked (full ClaimIssuer)', async () => {
        const { verifier, alice, aliceWallet, aliceAddress, issuerWallet, issuer, issuerAddress } = await setup();
        const old = await writeSet(alice, issuerWallet, issuerAddress, [D1, D2]);
        await writeSet(alice, issuerWallet, issuerAddress, [D2]);
        await (await issuer.connect(issuerWallet).revokeClaimBySignature(old.signature)).wait();

        // Replaying the older set, which still lists D1, is refused by the
        // identity contract itself (isClaimValid fails on the revoked signature).
        let replayReverted = false;
        try {
            await (await alice.connect(aliceWallet)
                .addClaim(TOPIC, 1, issuerAddress, old.signature, old.data, '')).wait();
        } catch {
            replayReverted = true;
        }
        expect(replayReverted).to.equal(true);
        expect(await verifier.isCertificateValid(aliceAddress, TOPIC, D1)).to.equal(false);
        expect(await verifier.isCertificateValid(aliceAddress, TOPIC, D2)).to.equal(true);
    });

    it('explains why an identical certificate set cannot be issued again after revocation', async () => {
        // Given
        const { alice, issuerWallet, issuer, issuerAddress, trustedIssuersRegistry } = await setup();
        const old = await writeSet(alice, issuerWallet, issuerAddress, [D1]);
        await (await alice.connect(issuerWallet).removeClaim(claimIdOf(issuerAddress))).wait();
        await (await issuer.connect(issuerWallet).revokeClaimBySignature(old.signature)).wait();

        const issue = digest => addClaim(
            trustedIssuersRegistry, alice, issuer, issuerWallet, CLAIM_TOPICS_OBJ.CERTIFICATE,
            ethers.getBytes(encodeCertificateSet([digest])), 1, '', undefined, { checkRevocation: true }
        );
        // When the issuer submits the same set again
        const error = await issue(D1).catch(error => error);

        // Then
        expect(error).to.be.instanceOf(Error);
        expect(error.message).to.include('This exact certificate set was revoked');
        // When the issuer submits a different set
        await issue(D2);
        // Then
        expect(decodeCertificateSet((await alice.getClaim(claimIdOf(issuerAddress))).data)).to.deep.equal([D2]);
    });

    it('cannot block replay of an older set for an identity-proxy institution (documented limitation)', async () => {
        const { verifier, alice, aliceWallet, aliceAddress, issuerWallet, issuerAddress } = await setup('proxy');
        const old = await writeSet(alice, issuerWallet, issuerAddress, [D1, D2]);
        await writeSet(alice, issuerWallet, issuerAddress, [D2]);
        expect(await verifier.isCertificateValid(aliceAddress, TOPIC, D1)).to.equal(false);

        // The proxy has no revoked-signature set, so the old version is still
        // valid and the student can restore the revoked certificate.
        await (await alice.connect(aliceWallet).addClaim(TOPIC, 1, issuerAddress, old.signature, old.data, '')).wait();
        expect(await verifier.isCertificateValid(aliceAddress, TOPIC, D1)).to.equal(true);
    });

    it('de-accreditation is reversible; a certificate removed from the set stays revoked', async () => {
        const {
            verifier, trustedIssuersRegistry, deployerWallet,
            alice, aliceAddress, issuerWallet, issuerAddress,
        } = await setup();
        await writeSet(alice, issuerWallet, issuerAddress, [D1, D2]);
        await writeSet(alice, issuerWallet, issuerAddress, [D2]);

        await (await trustedIssuersRegistry.connect(deployerWallet).removeTrustedIssuer(issuerAddress)).wait();
        expect(await verifier.isCertificateValid(aliceAddress, TOPIC, D2)).to.equal(false);

        await (await trustedIssuersRegistry.connect(deployerWallet).addTrustedIssuer(issuerAddress, ALL_TOPICS)).wait();
        expect(await verifier.isCertificateValid(aliceAddress, TOPIC, D2)).to.equal(true);
        expect(await verifier.isCertificateValid(aliceAddress, TOPIC, D1)).to.equal(false);
    });

    it('a malformed set from one accredited issuer does not block another issuer', async () => {
        const { deployerWallet, trustedIssuersRegistry, identityFactory } =
            await loadFixture(deployFullTREXSuiteFixture);
        const [aliceWallet, , issuerWallet, otherWallet] = await ethers.getSigners();

        // Accredit the misbehaving issuer first, so the verifier visits it first.
        const { claimIssuerContract: other } =
            await deployClaimIssuer(trustedIssuersRegistry, otherWallet, deployerWallet);
        const { claimIssuerContract: issuer } =
            await deployClaimIssuer(trustedIssuersRegistry, issuerWallet, deployerWallet);
        const alice = await deployIdentity(identityFactory, aliceWallet.address, 'alice-malformed', deployerWallet);
        await addKeyToIdentity(alice, aliceWallet, issuerWallet, SIGN_CLAIM_PURPOSE, ECDSA_KEY_TYPE);
        await addKeyToIdentity(alice, aliceWallet, otherWallet, SIGN_CLAIM_PURPOSE, ECDSA_KEY_TYPE);

        const aliceAddress = await alice.getAddress();
        const otherAddress = await other.getAddress();
        const garbage = ethers.toUtf8Bytes('{"not":"a certificate set"}');
        const garbageSig = await signClaim(otherWallet, aliceAddress, garbage);
        await (await alice.connect(otherWallet).addClaim(TOPIC, 1, otherAddress, garbageSig, garbage, '')).wait();
        await writeSet(alice, issuerWallet, await issuer.getAddress(), [D1]);

        const verifier = await ethers.deployContract(
            'CertificateVerifier', [await trustedIssuersRegistry.getAddress()], deployerWallet
        );
        expect(await verifier.isCertificateValid(aliceAddress, TOPIC, D1)).to.equal(true);
        expect(await verifier.isCertificateValid(aliceAddress, TOPIC, D2)).to.equal(false);
    });

    it('rejects a set written by a non-accredited issuer via a direct contract call', async () => {
        const { deployerWallet, trustedIssuersRegistry, identityFactory } =
            await loadFixture(deployFullTREXSuiteFixture);
        const [aliceWallet, , , rogueWallet] = await ethers.getSigners();

        const rogue = await new ethers.ContractFactory(ClaimIssuer.abi, ClaimIssuer.bytecode, rogueWallet)
            .deploy(rogueWallet.address);
        await rogue.connect(rogueWallet).addKey(
            ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['address'], [rogueWallet.address])),
            SIGN_CLAIM_PURPOSE, ECDSA_KEY_TYPE
        );
        const alice = await deployIdentity(identityFactory, aliceWallet.address, 'alice-rogue-set', deployerWallet);
        await addKeyToIdentity(alice, aliceWallet, rogueWallet, SIGN_CLAIM_PURPOSE, ECDSA_KEY_TYPE);
        await writeSet(alice, rogueWallet, await rogue.getAddress(), [D1]);

        const verifier = await ethers.deployContract(
            'CertificateVerifier', [await trustedIssuersRegistry.getAddress()], deployerWallet
        );
        expect(await verifier.isCertificateValid(await alice.getAddress(), TOPIC, D1)).to.equal(false);
    });

    it('reports the on-chain execution gas of a digest verification (single accredited issuer)', async () => {
        const { verifier, alice, aliceAddress, issuerWallet, issuerAddress } = await setup();
        await writeSet(alice, issuerWallet, issuerAddress, [D1, D2]);
        const gas = await verifier.isCertificateValid.estimateGas(aliceAddress, TOPIC, D2);
        console.log(`      [measure] isCertificateValid execution gas (1 issuer, 2 certificates): ${gas.toString()}`);
        expect(Number(gas)).to.be.greaterThan(0);
    });
});
