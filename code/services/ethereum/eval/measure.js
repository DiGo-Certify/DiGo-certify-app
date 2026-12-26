/*
 * eval/measure.js — per-operation microbenchmark harness (RQ1, RQ2, RQ4)
 *
 * Run from code/services/ethereum:
 *   REPS=30 ETH_USD=3000 npx hardhat run eval/measure.js
 *   REPS=30 npx hardhat run eval/measure.js --network sepolia   # latency
 *
 * It measures gas + cost + latency for each certificate life-cycle operation
 * and appends one CSV row per run to eval/results/measure.csv.
 *
 * STATUS: every life-cycle operation in the catalog is wired — deployIdentity,
 * the certificate-set life cycle (first certificate = addClaim:cold, further
 * certificate = certificate:append, correction = addClaim:warm +
 * revokeClaimBySignature, revoke one, revoke the last one; see
 * eval/lib/certificates.js), addKeyToIdentity, addTrustedIssuer,
 * deployClaimIssuer and its lightweight alternative onboardIssuerIdentity
 * (issuer as identity proxy), the contract deployments, and the E4 validation
 * path (on-chain CertificateVerifier.certifyingIssuer). See the "Operation
 * catalog" section of ../README.md for the catalog.
 *
 * Gas is the primary, deterministic metric (identical on any EVM chain). On the
 * local network the cost columns are ~0 and are computed in post-processing from
 * gasUsed using the scenario grid in ../README.md (Experiments, E2); on a
 * testnet the cost columns are meaningful.
 */

const fs = require('fs');
const path = require('path');
const hre = require('hardhat');
const { ethers, network } = hre;

// Reuse the project's test fixtures for a fresh, funded setup on the local net.
const { deployFullTREXSuiteFixture } = require('../test/fixtures');
const {
    contracts: { ClaimIssuer, Identity },
} = require('@onchain-id/solidity');

// Real operation implementations.
const { deployIdentity } = require('../scripts/identities/deploy-identity');
const { deployClaimIssuer } = require('../scripts/claimIssuer/deploy-claim-issuer');
const { addKeyToIdentity } = require('../scripts/claimIssuer/addKeyToIdentity');
const { CLAIM_TOPICS, CLAIM_TOPICS_OBJ } = require('../scripts/claims/claimTopics');
const { getClaimsByTopic } = require('../scripts/claims/getClaimsByTopic');
const { decodeCertificateSet } = require('../scripts/claims/certificateSet');
const {
    CERTIFICATE_TOPIC,
    certificateEntry,
    sendCertificateSet,
    certificateClaimId,
} = require('./lib/certificates');

const REPS = Number(process.env.REPS ?? 30);
const DEPLOY_REPS = Number(process.env.DEPLOY_REPS ?? 3); // deploy gas is deterministic
const ETH_USD = Number(process.env.ETH_USD ?? 3000);
const OUT_DIR = path.join(__dirname, 'results');
const CSV = path.join(OUT_DIR, 'measure.csv');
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

/** Append one CSV row from a raw gas figure (used for composites too). */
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

/** Compute cost from a receipt and append one CSV row. */
async function recordReceipt(operation, run, receipt, latencyMs, params = {}) {
    await recordGas(
        operation, run, receipt.gasUsed, receipt.gasPrice, latencyMs, receipt.blockNumber, params
    );
}

/**
 * Measure a state-changing operation over REPS runs.
 * @param {string} operation  label for the CSV
 * @param {(run:number)=>Promise<object>} mkTx  returns a *fresh* pending tx each
 *        run (vary inputs so one-shot ops still yield a distribution)
 * @param {(run:number)=>object} [params]  extra params to record per run
 */
async function measure(operation, mkTx, params = () => ({})) {
    for (let run = 0; run < REPS; run++) {
        const t0 = performance.now();
        const tx = await mkTx(run); // sends the tx
        const receipt = await tx.wait(); // 1 confirmation
        await recordReceipt(operation, run, receipt, performance.now() - t0, params(run));
    }
    console.log(`[✓] ${operation}: ${REPS} runs -> ${CSV}`);
}

/**
 * Measure a deployment (gas + bytecode size). Pass a factory-style deploy fn
 * returning a freshly deployed contract.
 */
async function measureDeploy(operation, deployFn, reps = DEPLOY_REPS) {
    for (let run = 0; run < reps; run++) {
        const t0 = performance.now();
        const contract = await deployFn(run);
        const receipt = await contract.deploymentTransaction().wait();
        const latencyMs = performance.now() - t0;
        const code = await ethers.provider.getCode(await contract.getAddress());
        const bytecodeBytes = (code.length - 2) / 2; // strip 0x, 2 hex chars/byte
        await recordReceipt(operation, run, receipt, latencyMs, { bytecodeBytes });
    }
    console.log(`[✓] ${operation}: ${reps} runs -> ${CSV}`);
}

/**
 * Measure a read-only op (0 gas to caller): record its estimated compute gas and
 * the RPC round-trip latency.
 */
async function measureView(operation, estimateFn, callFn, params = {}) {
    const est = await estimateFn();
    const paramsJson = JSON.stringify(params);
    for (let run = 0; run < REPS; run++) {
        const t0 = performance.now();
        await callFn();
        const latencyMs = performance.now() - t0;
        appendRow([
            new Date().toISOString(), network.name, operation, run,
            est.toString(), '0', '0', '0', latencyMs.toFixed(1), '-', paramsJson,
        ]);
    }
    console.log(`[✓] ${operation} (view): ${REPS} runs -> ${CSV}`);
}

async function main() {
    console.log(`network=${network.name} reps=${REPS}`);

    // ---- Shared setup (fresh suite + identity factory) -------------------
    const suite = await deployFullTREXSuiteFixture();
    const { deployerWallet, identityFactory, trustedIssuersRegistry } = suite;

    // ====================================================================
    // E1 — per-operation gas microbenchmarks
    // ====================================================================

    // --- deployIdentity (fresh subject + salt each run; deployer pays) ----
    await measure(
        'deployIdentity',
        async run => {
            const subject = ethers.Wallet.createRandom().address;
            const salt = `student-${run}-${Math.floor(performance.now())}`;
            return identityFactory.connect(deployerWallet).createIdentity(subject, salt);
        },
        run => ({ run })
    );

    // --- Certificate-set life cycle ----------------------------------------
    // Setup: one trusted claim issuer (a full ClaimIssuer, so previous versions
    // of a set can be revoked by signature), reused across runs.
    const signers = await ethers.getSigners();
    const claimIssuerWallet = signers[2]; // signers[0]=deployer, [1]=agent (fixture)
    const { claimIssuerContract } = await deployClaimIssuer(
        trustedIssuersRegistry,
        claimIssuerWallet,
        deployerWallet
    );
    const issuerAddress = await claimIssuerContract.getAddress();
    const claimIssuer = claimIssuerContract.connect(claimIssuerWallet);
    const claimTopic = CLAIM_TOPICS_OBJ.CERTIFICATE;

    // Write a new version of `id`'s set and record it; returns the receipt and
    // keeps id.entries / id.signature pointing at the current version.
    async function writeSet(id, entries) {
        const t0 = performance.now();
        const { tx, data, signature } = await sendCertificateSet(
            id.identity, claimIssuerContract, claimIssuerWallet, entries
        );
        const receipt = await tx.wait();
        const ms = performance.now() - t0;
        id.entries = entries;
        id.signature = signature;
        return { receipt, ms, bytes: data.length };
    }

    // Revoke a previous version of a set (full ClaimIssuer only).
    async function revokeVersion(signature) {
        const t0 = performance.now();
        const receipt = await (await claimIssuer.revokeClaimBySignature(signature)).wait();
        return { receipt, ms: performance.now() - t0 };
    }

    // FIRST certificate: fresh identity (+ issuer key authorised) per run, first
    // write to the (issuer, topic) slot -> ClaimAdded, a set of one. Bounded by
    // the number of funded signers on the local network.
    const available = signers.length - 3; // reserve 0,1,2
    const coldRuns = Math.min(REPS, Math.max(available, 0));
    if (coldRuns < REPS) {
        console.warn(
            `[!] addClaim:cold capped at ${coldRuns} runs (only ${available} funded ` +
            `student signers). Increase accounts in hardhat.config.js for more.`
        );
    }
    const identities = [];
    for (let run = 0; run < coldRuns; run++) {
        const studentWallet = signers[3 + run];
        const identity = await deployIdentity(
            identityFactory,
            studentWallet.address,
            `student-cold-${run}`,
            deployerWallet
        );
        // Authorise the issuer's CLAIM_SIGNER key on the student identity.
        await addKeyToIdentity(identity, studentWallet, claimIssuerWallet, 3, 1);

        const id = { identity, studentWallet };
        const { receipt, ms, bytes } = await writeSet(id, [certificateEntry(`s${run}-0`)]);
        await recordReceipt('addClaim:cold', run, receipt, ms, { certificates: 1, bytes });
        identities.push(id);
    }
    console.log(`[✓] addClaim:cold (first certificate): ${coldRuns} runs -> ${CSV}`);

    // FURTHER certificate: the same institution issues a second certificate to
    // each of those students -> rewrite of the existing slot, set grows 1 -> 2.
    for (let run = 0; run < identities.length; run++) {
        const id = identities[run];
        const { receipt, ms, bytes } = await writeSet(id, [...id.entries, certificateEntry(`s${run}-1`)]);
        await recordReceipt('certificate:append', run, receipt, ms, { certificates: 2, bytes });
    }
    console.log(`[✓] certificate:append (further certificate): ${identities.length} runs -> ${CSV}`);

    // CORRECTION: on one identity, replace the last certificate's digest each run
    // (same set size) and revoke the previous version's signature. Records the
    // rewrite (addClaim:warm, also the generic update path), the revocation, and
    // their sum. Not signer-bound.
    const warm = identities[0];
    if (warm) {
        for (let run = 0; run < REPS; run++) {
            const previous = warm.signature;
            const entries = [...warm.entries.slice(0, -1), certificateEntry(`s0-fix${run}`)];
            const w = await writeSet(warm, entries);
            const r = await revokeVersion(previous);
            const params = { certificates: entries.length, bytes: w.bytes };
            await recordReceipt('addClaim:warm', run, w.receipt, w.ms, params);
            await recordReceipt('revokeClaimBySignature', run, r.receipt, r.ms);
            await recordGas('certificate:correct', run, w.receipt.gasUsed + r.receipt.gasUsed,
                r.receipt.gasPrice, w.ms + r.ms, r.receipt.blockNumber,
                { ...params, parts: 'addClaim:warm+revokeClaimBySignature' });
        }
        console.log(`[✓] certificate:correct (addClaim:warm + revokeClaimBySignature): ${REPS} runs -> ${CSV}`);
    }

    // REVOKE ONE of two certificates (set 2 -> 1), then REVOKE THE LAST one
    // (removeClaim), each followed by revoking the previous version. Uses the
    // remaining identities (identities[0] keeps its set for validation below).
    const revokable = identities.slice(1);
    for (let run = 0; run < revokable.length; run++) {
        const id = revokable[run];
        const previous = id.signature;
        const w = await writeSet(id, id.entries.slice(1));
        const r = await revokeVersion(previous);
        await recordGas('certificate:revoke-one', run, w.receipt.gasUsed + r.receipt.gasUsed,
            r.receipt.gasPrice, w.ms + r.ms, r.receipt.blockNumber,
            { certificates: 1, parts: 'addClaim:rewrite+revokeClaimBySignature' });
    }
    console.log(`[✓] certificate:revoke-one: ${revokable.length} runs -> ${CSV}`);
    for (let run = 0; run < revokable.length; run++) {
        const id = revokable[run];
        const t0 = performance.now();
        const rm = await (await id.identity.connect(claimIssuerWallet)
            .removeClaim(certificateClaimId(issuerAddress))).wait();
        const msRemove = performance.now() - t0;
        const r = await revokeVersion(id.signature);
        await recordGas('certificate:revoke-last', run, rm.gasUsed + r.receipt.gasUsed,
            r.receipt.gasPrice, msRemove + r.ms, r.receipt.blockNumber,
            { certificates: 0, parts: 'removeClaim+revokeClaimBySignature' });
    }
    console.log(`[✓] certificate:revoke-last: ${revokable.length} runs -> ${CSV}`);

    // --- addKeyToIdentity (fresh CLAIM_SIGNER key each run, on an existing
    // identity; addKeyToIdentity returns event args, so we send addKey here) ---
    if (identities.length) {
        const { identity, studentWallet } = identities[0];
        await measure(
            'addKeyToIdentity',
            () =>
                identity
                    .connect(studentWallet) // owner holds the management key
                    .addKey(keyHash(ethers.Wallet.createRandom().address), 3, 1) // CLAIM_SIGNER, ECDSA
        );
    }

    // --- addTrustedIssuer (fresh suite to respect the 50-issuer cap) ------
    const topics = CLAIM_TOPICS.map(t => ethers.id(t));
    {
        const s = await deployFullTREXSuiteFixture();
        const runs = Math.min(REPS, 45); // registry rejects the 50th issuer
        if (runs < REPS) console.warn(`[!] addTrustedIssuer capped at ${runs} (registry limit 50)`);
        for (let run = 0; run < runs; run++) {
            const addr = ethers.Wallet.createRandom().address;
            const t0 = performance.now();
            const receipt = await (
                await s.trustedIssuersRegistry
                    .connect(s.deployerWallet)
                    .addTrustedIssuer(addr, topics)
            ).wait();
            await recordReceipt('addTrustedIssuer', run, receipt, performance.now() - t0, {
                topics: topics.length,
            });
        }
        console.log(`[✓] addTrustedIssuer: ${runs} runs -> ${CSV}`);
    }

    // --- deployClaimIssuer (composite: deploy ClaimIssuer + self claim key +
    // addTrustedIssuer; mirrors scripts/claimIssuer/deploy-claim-issuer.js) ---
    {
        const s = await deployFullTREXSuiteFixture();
        const runs = Math.min(REPS, 45);
        if (runs < REPS) console.warn(`[!] deployClaimIssuer capped at ${runs} (registry limit 50)`);
        for (let run = 0; run < runs; run++) {
            const w = s.deployerWallet; // funded; becomes the issuer's management key
            const t0 = performance.now();
            const ci = await new ethers.ContractFactory(
                ClaimIssuer.abi, ClaimIssuer.bytecode, w
            ).deploy(w.address);
            await ci.waitForDeployment();
            const rDeploy = await ci.deploymentTransaction().wait();
            const rKey = await (await ci.connect(w).addKey(keyHash(w.address), 3, 1)).wait();
            const rTI = await (
                await s.trustedIssuersRegistry.connect(w).addTrustedIssuer(await ci.getAddress(), topics)
            ).wait();
            const total = rDeploy.gasUsed + rKey.gasUsed + rTI.gasUsed;
            await recordGas('deployClaimIssuer', run, total, rTI.gasPrice, performance.now() - t0,
                rTI.blockNumber, { parts: 'deploy+addKey+addTrustedIssuer' });
        }
        console.log(`[✓] deployClaimIssuer: ${runs} runs -> ${CSV}`);
    }

    // --- onboardIssuerIdentity (composite: createIdentity + addKey +
    // addTrustedIssuer; the institution is registered as a lightweight identity
    // proxy through the factory instead of a full ClaimIssuer contract. Mirrors
    // scripts/claimIssuer/deploy-issuer-identity.js) ------------------------
    {
        const s = await deployFullTREXSuiteFixture();
        const runs = Math.min(REPS, 45);
        if (runs < REPS) console.warn(`[!] onboardIssuerIdentity capped at ${runs} (registry limit 50)`);
        for (let run = 0; run < runs; run++) {
            // Fresh institution wallet, funded so it can send its own addKey tx.
            const iw = ethers.Wallet.createRandom().connect(ethers.provider);
            await (await s.deployerWallet.sendTransaction({
                to: iw.address, value: ethers.parseEther('1'),
            })).wait();
            const t0 = performance.now();
            // 1. Lightweight identity proxy for the institution (factory owner pays).
            const rId = await (
                await s.identityFactory.connect(s.deployerWallet).createIdentity(iw.address, `issuer-${run}`)
            ).wait();
            const issuerIdAddr = await s.identityFactory.getIdentity(iw.address);
            const issuerId = new ethers.Contract(issuerIdAddr, Identity.abi, iw);
            // 2. Authorise the institution's own key as a CLAIM_SIGNER.
            const rKey = await (await issuerId.addKey(keyHash(iw.address), 3, 1)).wait();
            // 3. Accredit the issuer identity in the registry.
            const rTI = await (
                await s.trustedIssuersRegistry.connect(s.deployerWallet).addTrustedIssuer(issuerIdAddr, topics)
            ).wait();
            const total = rId.gasUsed + rKey.gasUsed + rTI.gasUsed;
            await recordGas('onboardIssuerIdentity', run, total, rTI.gasPrice, performance.now() - t0,
                rTI.blockNumber, { parts: 'createIdentity+addKey+addTrustedIssuer' });
        }
        console.log(`[✓] onboardIssuerIdentity: ${runs} runs -> ${CSV}`);
    }

    // ====================================================================
    // E1 — deployments (gas + bytecode size; bytecode vs. EIP-170 = 24576 B)
    // ====================================================================
    {
        const [w] = await ethers.getSigners();
        // T-REX implementation contracts (compiled locally, no constructor args)
        for (const name of [
            'Token', 'ClaimTopicsRegistry', 'TrustedIssuersRegistry',
            'IdentityRegistry', 'IdentityRegistryStorage', 'ModularCompliance',
        ]) {
            await measureDeploy(`deploy:${name}`, () => ethers.deployContract(name, w));
        }
        // OnchainID implementations (from @onchain-id/solidity artifacts)
        await measureDeploy('deploy:ClaimIssuer', () =>
            new ethers.ContractFactory(ClaimIssuer.abi, ClaimIssuer.bytecode, w).deploy(w.address));
        await measureDeploy('deploy:Identity', () =>
            new ethers.ContractFactory(Identity.abi, Identity.bytecode, w).deploy(w.address, true));
    }

    // ====================================================================
    // E4 — validation (0 gas to the caller; latency + view gas)
    // ====================================================================
    // Both paths are read-only (external callers pay 0 gas via eth_call). We
    // record the estimated on-chain compute gas of each (the cost it WOULD incur
    // if invoked from within a transaction) alongside the RPC round-trip latency:
    //
    //   'validate:onchain-view' -- the VERDICT: CertificateVerifier.certifyingIssuer
    //                              takes the presented certificate's SHA-256 digest
    //                              and, in one call, walks the trusted-issuer
    //                              registry, finds the digest in an accredited
    //                              issuer's signed certificate set, and checks the
    //                              issuer's isClaimValid.
    //   'validate:display-read' -- what the client additionally fetches to SHOW the
    //                              certificate (course, grade): the subject's
    //                              CERTIFICATE claims, decoded off-chain. It does
    //                              not affect the verdict.
    //
    // warm.identity holds a two-certificate set; the presented certificate is
    // the one at the end of it.
    if (warm) {
        const subject = await warm.identity.getAddress();
        const topicId = BigInt(CERTIFICATE_TOPIC);
        const presentedDigest = warm.entries.at(-1).digest;

        const verifier = await ethers.deployContract(
            'CertificateVerifier',
            [await trustedIssuersRegistry.getAddress()],
            deployerWallet
        );
        const issuer = await verifier.certifyingIssuer(subject, topicId, presentedDigest);
        if (issuer !== issuerAddress) throw new Error('validation setup: digest not certified');

        await measureView(
            'validate:onchain-view',
            () => verifier.certifyingIssuer.estimateGas(subject, topicId, presentedDigest),
            async () => {
                await verifier.certifyingIssuer(subject, topicId, presentedDigest);
            },
            { issuers: 1, certificates: warm.entries.length }
        );
        await measureView(
            'validate:display-read',
            () => warm.identity.getClaimIdsByTopic.estimateGas(CERTIFICATE_TOPIC),
            async () => {
                const claims = await getClaimsByTopic(warm.identity, claimTopic);
                claims.flatMap(c => decodeCertificateSet(c.data));
            }
        );
    }

    console.log('\nDone. Summarise eval/results/measure.csv into the paper tables.');
}

main().catch(err => {
    console.error(err);
    process.exitCode = 1;
});
