/*
 * eval/sweeps.js — scalability sweeps (RQ3)
 *
 * Run from code/services/ethereum:
 *   REPS=10 STEP=5 npx hardhat run eval/sweeps.js
 *   SWEEPS=set MAX_SET=20 npx hardhat run eval/sweeps.js   # one sweep only
 *
 * Each size checkpoint is sampled REPS times for the noisy (latency) metrics.
 * Outputs under eval/results/:
 *   sweep-issuers.csv          — raw: one row per (registrySize, rep)
 *   sweep-issuers-summary.csv  — median/p95/min/max latency per registrySize
 *   sweep-claims.csv           — raw: one row per (claimsHeld, rep)
 *   sweep-claims-summary.csv   — addClaim gas, certifyingIssuer gas (first/last
 *                                issuer) and verification latency per claimsHeld
 *   sweep-set.csv              — raw: one row per (certificates in the set, rep)
 *   sweep-set-summary.csv      — rewrite gas, verification gas, and verification
 *                                latency per certificate-set size
 *
 * Gas is deterministic (same state => same gas), so it is recorded once per size
 * and repeated across the rep rows for convenience; the distributions worth
 * summarising are the latencies. Summarise the *-summary.csv files into the
 * paper's figures/tables; keep the raw CSVs as the replication artifact.
 *
 * FINDINGS BAKED IN:
 *  - TrustedIssuersRegistry HARD-CAPS the registry at 50
 *    (require(_trustedIssuers.length < 50)); the sweep is clamped to 49.
 *  - Identity.addClaim validates external issuers on-chain (isClaimValid), so
 *    sweep 2 seeds with REAL ClaimIssuer contracts, not dummy addresses.
 */

const fs = require('fs');
const path = require('path');
const hre = require('hardhat');
const { ethers, network } = hre;
const {
    contracts: { ClaimIssuer },
} = require('@onchain-id/solidity');

const { deployFullTREXSuiteFixture } = require('../test/fixtures');
const { deployIdentity } = require('../scripts/identities/deploy-identity');
const { CLAIM_TOPICS, CLAIM_TOPICS_OBJ } = require('../scripts/claims/claimTopics');
const { deployClaimIssuer } = require('../scripts/claimIssuer/deploy-claim-issuer');
const { addKeyToIdentity } = require('../scripts/claimIssuer/addKeyToIdentity');
const {
    CERTIFICATE_TOPIC,
    certificateEntry,
    certificateEntries,
    setData,
    signSet,
    sendCertificateSet,
} = require('./lib/certificates');

const REGISTRY_CAP = 49; // TrustedIssuersRegistry allows strictly < 50
const MAX_ISSUERS = Math.min(Number(process.env.MAX_ISSUERS ?? REGISTRY_CAP), REGISTRY_CAP);
const MAX_CLAIMS = Number(process.env.MAX_CLAIMS ?? 30);
const STEP = Number(process.env.STEP ?? 5);
const MAX_SET = Number(process.env.MAX_SET ?? 20);
const SET_STEP = Number(process.env.SET_STEP ?? 1);
const REPS = Number(process.env.REPS ?? 10);
const OUT_DIR = path.join(__dirname, 'results');

function writer(file, header) {
    const p = path.join(OUT_DIR, file);
    if (!fs.existsSync(OUT_DIR)) fs.mkdirSync(OUT_DIR, { recursive: true });
    if (!fs.existsSync(p)) fs.writeFileSync(p, header + '\n');
    return row => fs.appendFileSync(p, row.join(',') + '\n');
}

const median = a => {
    const s = [...a].sort((x, y) => x - y);
    const m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
// nearest-rank percentile (p in 0..100)
const pct = (a, p) => {
    const s = [...a].sort((x, y) => x - y);
    const i = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
    return s[i];
};
const fx = n => Number(n).toFixed(1);

function keyHash(address) {
    return ethers.keccak256(
        ethers.AbiCoder.defaultAbiCoder().encode(['address'], [address])
    );
}

/* ---- Sweep 1: issuer-resolution cost vs. trusted-issuer registry size ----
 * The issuance path resolves authorised issuers via
 * getTrustedIssuersForClaimTopic; we measure its (view) gas and latency as the
 * registry grows. Seeding uses random addresses (addTrustedIssuer accepts them).
 */
async function sweepIssuers() {
    const raw = writer('sweep-issuers.csv', 'iso,network,registrySize,rep,resolveGas,resolveMs');
    const sum = writer(
        'sweep-issuers-summary.csv',
        'network,registrySize,reps,resolveGas,resolveMs_med,resolveMs_p95,resolveMs_min,resolveMs_max'
    );
    const { deployerWallet, trustedIssuersRegistry } = await deployFullTREXSuiteFixture();

    const topics = CLAIM_TOPICS.map(t => ethers.id(t)); // [INSTITUTION, STUDENT, CERTIFICATE]
    const certTopic = ethers.id(CLAIM_TOPICS_OBJ.CERTIFICATE);

    let current = 0;
    for (let size = STEP; size <= MAX_ISSUERS; size += STEP) {
        while (current < size) {
            const addr = ethers.Wallet.createRandom().address;
            await (
                await trustedIssuersRegistry.connect(deployerWallet).addTrustedIssuer(addr, topics)
            ).wait();
            current++;
        }

        const msSamples = [];
        let resolveGas = 0n;
        for (let rep = 0; rep < REPS; rep++) {
            resolveGas =
                await trustedIssuersRegistry.getTrustedIssuersForClaimTopic.estimateGas(certTopic);
            const t0 = performance.now();
            await trustedIssuersRegistry.getTrustedIssuersForClaimTopic(certTopic);
            const ms = performance.now() - t0;
            msSamples.push(ms);
            raw([new Date().toISOString(), network.name, size, rep, resolveGas.toString(), fx(ms)]);
        }
        sum([
            network.name, size, REPS, resolveGas.toString(),
            fx(median(msSamples)), fx(pct(msSamples, 95)),
            fx(Math.min(...msSamples)), fx(Math.max(...msSamples)),
        ]);
        console.log(`[i] registrySize=${size} resolveGas=${resolveGas} readMs med=${fx(median(msSamples))} p95=${fx(pct(msSamples, 95))}`);
    }
    console.log(`[✓] sweep-issuers (capped at ${MAX_ISSUERS}; registry limit is 50)`);
}

/* ---- Sweep 2: write gas + on-chain verification cost vs. claims per identity -
 * claimId = keccak256(issuer, topic), so N claims under ONE topic require N
 * distinct issuers. We deploy N real ClaimIssuer contracts (management key =
 * deployer, signing key = a fresh wallet), accredit each in the trusted-issuer
 * registry for the certificate topic, and add one certificate set (of one
 * certificate) from each to a single identity, sent by the identity owner.
 *
 * CertificateVerifier.certifyingIssuer iterates the accredited issuers in
 * registry order, reading and decoding each issuer's set until the digest is
 * found. We record its execution gas for the FIRST issuer's digest (found at
 * once) and the LAST issuer's (every set is scanned), and the latency of the
 * worst-case call.
 */
async function sweepClaims() {
    const raw = writer(
        'sweep-claims.csv',
        'iso,network,claimsHeld,rep,addClaimGas,verifyGasFirst,verifyGasLast,verifyMs'
    );
    const sum = writer(
        'sweep-claims-summary.csv',
        'network,claimsHeld,reps,addClaimGas,verifyGasFirst,verifyGasLast,verifyMs_med,verifyMs_p95,verifyMs_min,verifyMs_max'
    );
    const { deployerWallet, identityFactory, trustedIssuersRegistry } = await deployFullTREXSuiteFixture();
    const [studentWallet] = await ethers.getSigners();

    const identity = await deployIdentity(
        identityFactory, studentWallet.address, 'sweep-claims', deployerWallet
    );
    const verifier = await ethers.deployContract(
        'CertificateVerifier', [await trustedIssuersRegistry.getAddress()], deployerWallet
    );
    const subject = await identity.getAddress();
    const topic = ethers.id(CLAIM_TOPICS_OBJ.CERTIFICATE);
    const topicId = BigInt(topic);

    // Deploy one real ClaimIssuer whose signing key is `signer`, and accredit it.
    async function newIssuer() {
        const signer = ethers.Wallet.createRandom(); // signs off-chain only (no ETH)
        const issuer = await new ethers.ContractFactory(
            ClaimIssuer.abi, ClaimIssuer.bytecode, deployerWallet
        ).deploy(deployerWallet.address);
        await issuer.waitForDeployment();
        await (await issuer.connect(deployerWallet).addKey(keyHash(signer.address), 3, 1)).wait();
        await (
            await trustedIssuersRegistry.connect(deployerWallet).addTrustedIssuer(await issuer.getAddress(), [topic])
        ).wait();
        return { issuer, signer };
    }

    let held = 0;
    let lastAddGas = 0n;
    let firstDigest = null;
    let lastDigest = null;
    for (let n = STEP; n <= MAX_CLAIMS; n += STEP) {
        while (held < n) {
            const { issuer, signer } = await newIssuer();
            const issuerAddr = await issuer.getAddress();
            // Each institution's claim is a certificate set holding one certificate.
            const entry = certificateEntry(`sweep-${held}`);
            const data = setData([entry]);
            const signature = await signSet(signer, subject, data);
            const tx = await identity
                .connect(studentWallet)
                .addClaim(topic, 1, issuerAddr, signature, data, '');
            const receipt = await tx.wait();
            lastAddGas = receipt.gasUsed;
            if (firstDigest === null) firstDigest = entry.digest;
            lastDigest = entry.digest;
            held++;
        }

        const verifyGasFirst = await verifier.certifyingIssuer.estimateGas(subject, topicId, firstDigest);
        const verifyGasLast = await verifier.certifyingIssuer.estimateGas(subject, topicId, lastDigest);
        const msSamples = [];
        for (let rep = 0; rep < REPS; rep++) {
            const t0 = performance.now();
            const found = await verifier.certifyingIssuer(subject, topicId, lastDigest);
            const ms = performance.now() - t0;
            if (found === ethers.ZeroAddress) throw new Error(`sweep-claims: last digest not certified at n=${n}`);
            msSamples.push(ms);
            raw([new Date().toISOString(), network.name, n, rep, lastAddGas.toString(),
                verifyGasFirst.toString(), verifyGasLast.toString(), fx(ms)]);
        }
        sum([
            network.name, n, REPS, lastAddGas.toString(),
            verifyGasFirst.toString(), verifyGasLast.toString(),
            fx(median(msSamples)), fx(pct(msSamples, 95)),
            fx(Math.min(...msSamples)), fx(Math.max(...msSamples)),
        ]);
        console.log(`[i] claimsHeld=${n} addClaimGas=${lastAddGas} verifyGas first=${verifyGasFirst} last=${verifyGasLast} verifyMs med=${fx(median(msSamples))}`);
    }
    console.log('[✓] sweep-claims');
}

/* ---- Sweep 3: certificates per institution and student ---------------------
 * An institution keeps all certificates it issued to a student in ONE signed
 * certificate set. Issuing the k-th certificate rewrites the set with k digests,
 * so its gas grows with k, and on-chain verification scans the digest list.
 * One accredited ClaimIssuer and one student identity; for each set size we
 * record the gas of the rewrite that produced it, the execution gas of
 * CertificateVerifier.certifyingIssuer for the LAST digest (a full scan of the
 * list), and the verification read latency.
 */
async function sweepSet() {
    const raw = writer('sweep-set.csv', 'iso,network,certificates,rep,setBytes,writeGas,verifyGas,verifyMs');
    const sum = writer(
        'sweep-set-summary.csv',
        'network,certificates,reps,setBytes,writeGas,verifyGas,verifyMs_med,verifyMs_p95,verifyMs_min,verifyMs_max'
    );
    const { deployerWallet, identityFactory, trustedIssuersRegistry } = await deployFullTREXSuiteFixture();
    const [studentWallet, , issuerWallet] = await ethers.getSigners();

    const { claimIssuerContract } = await deployClaimIssuer(trustedIssuersRegistry, issuerWallet, deployerWallet);
    const identity = await deployIdentity(identityFactory, studentWallet.address, 'sweep-set', deployerWallet);
    await addKeyToIdentity(identity, studentWallet, issuerWallet, 3, 1);
    const verifier = await ethers.deployContract(
        'CertificateVerifier', [await trustedIssuersRegistry.getAddress()], deployerWallet
    );
    const subject = await identity.getAddress();
    const topicId = BigInt(CERTIFICATE_TOPIC);

    const all = certificateEntries('sweep-set', MAX_SET);
    for (let k = 1; k <= MAX_SET; k++) {
        // Issue the k-th certificate: rewrite the set with k entries.
        const entries = all.slice(0, k);
        const { tx, data } = await sendCertificateSet(identity, claimIssuerContract, issuerWallet, entries);
        const writeGas = (await tx.wait()).gasUsed;
        if (k % SET_STEP !== 0 && k !== 1) continue;

        const last = entries[k - 1].digest;
        const verifyGas = await verifier.certifyingIssuer.estimateGas(subject, topicId, last);
        const msSamples = [];
        for (let rep = 0; rep < REPS; rep++) {
            const t0 = performance.now();
            const issuer = await verifier.certifyingIssuer(subject, topicId, last);
            const ms = performance.now() - t0;
            if (issuer === ethers.ZeroAddress) throw new Error(`sweep-set: digest ${k} not certified`);
            msSamples.push(ms);
            raw([new Date().toISOString(), network.name, k, rep, data.length,
                writeGas.toString(), verifyGas.toString(), fx(ms)]);
        }
        sum([
            network.name, k, REPS, data.length, writeGas.toString(), verifyGas.toString(),
            fx(median(msSamples)), fx(pct(msSamples, 95)),
            fx(Math.min(...msSamples)), fx(Math.max(...msSamples)),
        ]);
        console.log(`[i] certificates=${k} bytes=${data.length} writeGas=${writeGas} verifyGas=${verifyGas} verifyMs med=${fx(median(msSamples))}`);
    }
    console.log('[✓] sweep-set');
}

async function main() {
    console.log(
        `network=${network.name} reps=${REPS} maxIssuers=${MAX_ISSUERS} maxClaims=${MAX_CLAIMS} step=${STEP} ` +
        `maxSet=${MAX_SET} setStep=${SET_STEP}`
    );
    const only = process.env.SWEEPS ? process.env.SWEEPS.split(',') : ['issuers', 'claims', 'set'];
    if (only.includes('issuers')) await sweepIssuers();
    if (only.includes('claims')) await sweepClaims();
    if (only.includes('set')) await sweepSet();
    console.log('\nDone. Summarise the *-summary.csv files into fig:eval-scale-issuers / fig:eval-scale-claims / the set-size figure.');
}

main().catch(err => {
    console.error(err);
    process.exitCode = 1;
});
