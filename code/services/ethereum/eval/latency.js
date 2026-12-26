/*
 * eval/latency.js — end-to-end latency harness (RQ4), for a live network
 *
 * Run from code/services/ethereum, against Sepolia (or any real network):
 *   REPS=20 npx hardhat run eval/latency.js --network sepolia
 *
 * Gas is already measured deterministically on the local net (measure.js); this
 * script measures only what a public network adds: wall-clock latency of the two
 * representative certificate operations against real block confirmations.
 *   - issue    : send addClaim writing the institution's certificate-set claim
 *                (eval/lib/certificates.js) -> confirmation. Run 0 is the first
 *                certificate (new claim); later runs rewrite the set with a new
 *                certificate of the same size (params.kind = first | rewrite).
 *   - validate : the verdict, CertificateVerifier.certifyingIssuer(identity,
 *                topic, digest) read round-trip (0 gas, eth_call)
 *   - validate:display-read : getClaimsByTopic round-trip, the claims the client
 *                fetches to display a certificate (not part of the verdict)
 *
 * WHY NOT deployFullTREXSuiteFixture: that test fixture fires state-changing txs
 * (addAndUseTREXVersion, addTokenFactory) without awaiting confirmation. On the
 * local auto-mining net that is instantaneous, but on a real network the next
 * deploy races ahead of them and reverts ("execution reverted" during
 * estimateGas). It is a local-net-only fixture.
 *
 * This harness therefore builds only what the measured paths actually need and
 * WAITS on every transaction: a single Identity, a single ClaimIssuer, and, for
 * validation, a bare TrustedIssuersRegistry (accrediting that ClaimIssuer) plus
 * the CertificateVerifier bound to it.
 *
 * SINGLE-KEY DESIGN. Every gas-paying call runs through ONE funded wallet
 * (getSigners()[0], i.e. the PRIVATE_KEY configured for the network): it owns the
 * Identity, owns and signs for the ClaimIssuer, and sends every addClaim. A
 * single funded Sepolia key suffices (a few hundredths of test-ETH for the whole
 * run, including the registry and verifier deployments).
 *
 * Latency is dominated by block time and RPC round-trips, not by gas, so cold vs.
 * warm storage is immaterial; we reuse one Identity/ClaimIssuer across reps.
 *
 * RESUMING. Set CLAIM_ISSUER, IDENTITY and/or VERIFIER to the addresses an
 * earlier run printed to reuse those contracts instead of deploying them again
 * (each costs several million gas on a public testnet).
 *
 * Output: eval/results/latency.csv (same schema as measure.csv) + a printed
 * median/p95 summary. Send me the CSV to fill tab:eval-latency.
 */

const fs = require('fs');
const path = require('path');
const hre = require('hardhat');
const { ethers, network } = hre;
const {
    contracts: { ClaimIssuer, Identity },
} = require('@onchain-id/solidity');

const { getClaimsByTopic } = require('../scripts/claims/getClaimsByTopic');
const { CLAIM_TOPICS_OBJ } = require('../scripts/claims/claimTopics');
const { certificateEntry, sendCertificateSet, CERTIFICATE_TOPIC } = require('./lib/certificates');

const REPS = Number(process.env.REPS ?? 20);
const ETH_USD = Number(process.env.ETH_USD ?? 3000);
const CONFIRMATIONS = Number(process.env.CONFIRMATIONS ?? 1);
const SIGN_CLAIM_PURPOSE = 3; // CLAIM_SIGNER
const ECDSA_KEY_TYPE = 1;
const OUT_DIR = path.join(__dirname, 'results');
const CSV = path.join(OUT_DIR, 'latency.csv');
const HEADER =
    'iso,network,operation,run,gasUsed,gasPriceGwei,costEth,costUsd,latencyMs,block,params\n';

function appendRow(cols) {
    if (!fs.existsSync(OUT_DIR)) fs.mkdirSync(OUT_DIR, { recursive: true });
    if (!fs.existsSync(CSV)) fs.writeFileSync(CSV, HEADER);
    fs.appendFileSync(CSV, cols.join(',') + '\n');
}

function keyHash(address) {
    return ethers.keccak256(
        ethers.AbiCoder.defaultAbiCoder().encode(['address'], [address])
    );
}

async function recordGas(operation, run, gasUsed, gasPrice, latencyMs, block, params = {}) {
    const gp = gasPrice ?? (await ethers.provider.getFeeData()).gasPrice ?? 0n;
    const costEth = Number(ethers.formatEther(gasUsed * gp));
    appendRow([
        new Date().toISOString(),
        network.name,
        operation,
        run,
        gasUsed.toString(),
        Number(ethers.formatUnits(gp, 'gwei')).toFixed(3),
        costEth.toFixed(8),
        (costEth * ETH_USD).toFixed(4),
        latencyMs.toFixed(1),
        block,
        JSON.stringify(params).replaceAll(',', ';'),
    ]);
}

async function recordReceipt(operation, run, receipt, latencyMs, params = {}) {
    await recordGas(
        operation, run, receipt.gasUsed, receipt.gasPrice, latencyMs, receipt.blockNumber, params
    );
}

const median = a => {
    const s = [...a].sort((x, y) => x - y);
    const m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const pct = (a, p) => {
    const s = [...a].sort((x, y) => x - y);
    const i = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
    return s[i];
};
const fx = n => Number(n).toFixed(1);

async function main() {
    console.log(`network=${network.name} reps=${REPS} confirmations=${CONFIRMATIONS}`);
    if (network.name === 'hardhat') {
        console.warn(
            '[!] Running on the in-process hardhat network: latencies are a lower ' +
            'bound (no real block time). Use --network sepolia for RQ4 figures.'
        );
    }

    const [funded] = await ethers.getSigners(); // = PRIVATE_KEY for the network
    console.log(`[i] funded wallet: ${funded.address}`);
    console.log(`[i] balance: ${ethers.formatEther(await ethers.provider.getBalance(funded.address))} ETH`);

    const feeData = await ethers.provider.getFeeData();
    if (feeData.gasPrice) {
        console.log(`[i] gas price: ${Number(ethers.formatUnits(feeData.gasPrice, 'gwei')).toFixed(2)} gwei`);
    }

    // ---- One-time setup, all paid by the single funded wallet, all awaited ---
    // Each contract can be reused from an earlier (e.g. interrupted) run by
    // setting its address: CLAIM_ISSUER, IDENTITY, VERIFIER. The addresses are
    // printed as each step completes.
    async function ensureSigningKey(contract, label) {
        if (!(await contract.keyHasPurpose(keyHash(funded.address), SIGN_CLAIM_PURPOSE))) {
            throw new Error(`${label}: the funded wallet holds no claim-signer key on it`);
        }
    }

    // 1) A ClaimIssuer owned + signed by the funded wallet.
    let claimIssuer;
    if (process.env.CLAIM_ISSUER) {
        claimIssuer = new ethers.Contract(process.env.CLAIM_ISSUER, ClaimIssuer.abi, funded);
        await ensureSigningKey(claimIssuer, 'CLAIM_ISSUER');
        console.log(`[i] ClaimIssuer (reused): ${process.env.CLAIM_ISSUER}`);
    } else {
        claimIssuer = await new ethers.ContractFactory(
            ClaimIssuer.abi, ClaimIssuer.bytecode, funded
        ).deploy(funded.address);
        await claimIssuer.waitForDeployment();
        await (await claimIssuer.connect(funded).addKey(
            keyHash(funded.address), SIGN_CLAIM_PURPOSE, ECDSA_KEY_TYPE
        )).wait();
        console.log(`[i] ClaimIssuer: ${await claimIssuer.getAddress()}`);
    }

    // 2) A subject Identity owned by the funded wallet; authorise the issuer's
    //    signing key on it so it may write (and send) claims.
    let identity;
    if (process.env.IDENTITY) {
        identity = new ethers.Contract(process.env.IDENTITY, Identity.abi, funded);
        await ensureSigningKey(identity, 'IDENTITY');
        console.log(`[i] Identity (reused): ${process.env.IDENTITY}`);
    } else {
        identity = await new ethers.ContractFactory(
            Identity.abi, Identity.bytecode, funded
        ).deploy(funded.address, false);
        await identity.waitForDeployment();
        await (await identity.connect(funded).addKey(
            keyHash(funded.address), SIGN_CLAIM_PURPOSE, ECDSA_KEY_TYPE
        )).wait();
        console.log(`[i] Identity: ${await identity.getAddress()}`);
    }

    // 3) For validation: a trusted-issuer registry accrediting the ClaimIssuer
    //    for the certificate topic, and the CertificateVerifier bound to it.
    let verifier;
    if (process.env.VERIFIER) {
        verifier = await ethers.getContractAt('CertificateVerifier', process.env.VERIFIER, funded);
        console.log(`[i] CertificateVerifier (reused): ${process.env.VERIFIER}`);
    } else {
        const registry = await ethers.deployContract('TrustedIssuersRegistry', funded);
        await registry.waitForDeployment();
        await (await registry.init()).wait();
        await (await registry.addTrustedIssuer(await claimIssuer.getAddress(), [CERTIFICATE_TOPIC])).wait();
        verifier = await ethers.deployContract('CertificateVerifier', [await registry.getAddress()], funded);
        await verifier.waitForDeployment();
        console.log(`[i] CertificateVerifier: ${await verifier.getAddress()}`);
    }

    // If a reused identity already holds this issuer's set, run 0 is a rewrite.
    const claimId = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
        ['address', 'uint256'], [await claimIssuer.getAddress(), CERTIFICATE_TOPIC]
    ));
    const hadClaim = (await identity.getClaim(claimId))[0] !== 0n;

    const topicName = CLAIM_TOPICS_OBJ.CERTIFICATE;

    // ---- Issuance latency: write the certificate set -> wait for confirmation
    const issueMs = [];
    let current = null;
    for (let run = 0; run < REPS; run++) {
        const entry = certificateEntry(`latency-${run}`);
        const t0 = performance.now();
        const { tx } = await sendCertificateSet(identity, claimIssuer, funded, [entry]);
        const receipt = await tx.wait(CONFIRMATIONS);
        const ms = performance.now() - t0;
        issueMs.push(ms);
        current = entry;
        const kind = run === 0 && !hadClaim ? 'first' : 'rewrite';
        await recordReceipt('issue', run, receipt, ms, { confirmations: CONFIRMATIONS, kind });
        console.log(`[i] issue run=${run} (${kind}) ${fx(ms)}ms gas=${receipt.gasUsed}`);
    }

    // ---- Validation latency: the on-chain verdict for the presented digest ---
    const subject = await identity.getAddress();
    const topicId = BigInt(CERTIFICATE_TOPIC);
    if ((await verifier.certifyingIssuer(subject, topicId, current.digest)) === ethers.ZeroAddress) {
        throw new Error('validation setup: the issued certificate does not verify');
    }
    const readMs = [];
    for (let run = 0; run < REPS; run++) {
        const t0 = performance.now();
        await verifier.certifyingIssuer(subject, topicId, current.digest);
        const ms = performance.now() - t0;
        readMs.push(ms);
        await recordGas('validate', run, 0n, 0n, ms, 0, { readOnly: true, path: 'certifyingIssuer' });
    }

    // ---- Display read: the claims the client fetches to show the certificate --
    const displayMs = [];
    for (let run = 0; run < REPS; run++) {
        const t0 = performance.now();
        await getClaimsByTopic(identity, topicName);
        const ms = performance.now() - t0;
        displayMs.push(ms);
        await recordGas('validate:display-read', run, 0n, 0n, ms, 0, { readOnly: true });
    }

    // ---- Printed summary (also derivable from the CSV) --------------------
    console.log('\n=== latency summary (ms) ===');
    console.log(`issue    : median=${fx(median(issueMs))} p95=${fx(pct(issueMs, 95))} min=${fx(Math.min(...issueMs))} max=${fx(Math.max(...issueMs))}`);
    console.log(`validate : median=${fx(median(readMs))} p95=${fx(pct(readMs, 95))} min=${fx(Math.min(...readMs))} max=${fx(Math.max(...readMs))}`);
    console.log(`display  : median=${fx(median(displayMs))} p95=${fx(pct(displayMs, 95))} min=${fx(Math.min(...displayMs))} max=${fx(Math.max(...displayMs))}`);
    console.log(`\nDone -> ${CSV}. Send this CSV to fill tab:eval-latency.`);
}

main().catch(err => {
    console.error(err);
    process.exitCode = 1;
});
