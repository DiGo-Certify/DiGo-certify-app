/*
 * eval/throughput.js: end-to-end latency and sustained throughput on the
 * permissioned consortium (RQ3: does the design run on a realistic permissioned
 * chain, and at what latency/throughput?).
 *
 * Run from code/services/ethereum, against the Besu QBFT consortium:
 *   BESU_RPC=http://<node-ip>:8545 npx hardhat run eval/throughput.js --network besu
 *
 * Two experiments:
 *   E-LAT  unloaded end-to-end issuance latency: submit one certificate at a
 *          time and time submit -> mined (QBFT has instant finality, so an
 *          included tx is final; this is the user-visible confirmation latency,
 *          floored by the block period). Reported as min/median/p95/max.
 *   E-TPS  sustained throughput: an open-loop streaming driver keeps up to
 *          MAX_INFLIGHT transactions in flight and measures the achieved
 *          mined-tx rate, then scans the produced blocks for txs/block and gas
 *          utilisation (the empirical counterpart of the analytical ceiling
 *          blockGasLimit / gasPerOp / blockPeriod).
 *
 * Workloads (WORKLOAD env). The certificate workloads write the institution's
 * certificate-set claim exactly as the app does (eval/lib/certificates.js):
 *   issue       FIRST certificate: every tx writes a new claim (a set of one) to a
 *               distinct, fresh student identity.
 *   issue-next  FURTHER certificate: every tx adds a second certificate to a
 *               distinct identity that already holds one from that institution
 *               (rewrite of the set, 1 -> 2).
 *   update      CORRECTION: every tx rewrites an institution's set on its one
 *               subject with a new certificate of the same size (one per issuer;
 *               the signature revocation that follows a correction is a separate
 *               tx, measured in measure.js, not here). `addClaim` is an alias,
 *               for the workload of earlier runs.
 *   transfer    0-value self-transfers spread across all funded signers:
 *               a chain-level ceiling independent of the application.
 *
 * Env knobs:
 *   WORKLOAD=issue|issue-next|update|transfer   TARGET=300   MAX_INFLIGHT=64
 *   LAT_REPS=20   N_ISSUERS=8   GAS_LIMIT_OP=900000
 *
 * N_ISSUERS parallel institutions each sign from their own account, so
 * throughput is bounded by block gas, not by one client's nonce sequence. Raise
 * MAX_INFLIGHT above the per-block gas capacity to actually saturate blocks.
 *
 * For issue / issue-next the student identities are created in bulk before the
 * measurement (createIdentityWithManagementKeys, pipelined): each is owned by a
 * fresh random wallet and lists its institution's signing key as a management
 * key, which also passes onlyClaimKey. This stands in for the app's per-student
 * addKey(CLAIM) authorisation so that thousands of identities need no funded
 * owner; the measured addClaim path is the same.
 *
 * Appends one summary row per experiment to eval/results/throughput.csv and, for
 * E-TPS, one row per tx to eval/results/throughput-txs.csv (submit/mined times).
 */

const fs = require('fs');
const path = require('path');
const hre = require('hardhat');
const { ethers, network } = hre;

const { deployFullTREXSuiteFixture } = require('../test/fixtures');
const { deployIdentity } = require('../scripts/identities/deploy-identity');
const { deployClaimIssuer } = require('../scripts/claimIssuer/deploy-claim-issuer');
const { addKeyToIdentity } = require('../scripts/claimIssuer/addKeyToIdentity');
const {
    contracts: { Identity },
} = require('@onchain-id/solidity');
const { certificateEntry, sendCertificateSet } = require('./lib/certificates');

const WORKLOAD = (process.env.WORKLOAD ?? 'update') === 'addClaim' ? 'update' : (process.env.WORKLOAD ?? 'update');
const CERT_WORKLOADS = ['issue', 'issue-next', 'update'];
const TARGET = Number(process.env.TARGET ?? 300);
const MAX_INFLIGHT = Number(process.env.MAX_INFLIGHT ?? 64);
const LAT_REPS = Number(process.env.LAT_REPS ?? 20);
// Parallel issuers (institutions). Each is an independent trusted ClaimIssuer with
// its own signing account and subject, so issuance is not serialised on one nonce
// and blocks can fill to the gas ceiling (the true consortium capacity).
const N_ISSUERS = Number(process.env.N_ISSUERS ?? 8);
const GAS_LIMIT_OP = Number(process.env.GAS_LIMIT_OP ?? 900000);
const GAS_LIMIT_IDENTITY = Number(process.env.GAS_LIMIT_IDENTITY ?? 1500000);
// Setup sends every identity creation from ONE account (the factory owner).
// Besu's transaction pool keeps at most 200 transactions per sender by default
// and rejects the rest, so setup keeps fewer than that in flight. The measured
// streams spread across N_ISSUERS senders and are not affected.
const SETUP_INFLIGHT_PER_SENDER = Number(process.env.SETUP_INFLIGHT_PER_SENDER ?? 150);
// Setup is not measured, so it runs at a gentler pace: on small validators,
// near-full blocks of cold first writes can take longer to build and import than
// the QBFT round timeout, and the resulting round changes can deadlock Besu.
const SETUP_INFLIGHT = Number(process.env.SETUP_INFLIGHT ?? 40);
// Before measuring, wait for IDLE_BLOCKS consecutive empty blocks, each arriving
// on time, so the stream starts from a settled chain.
const IDLE_BLOCKS = Number(process.env.IDLE_BLOCKS ?? 5);
// Abort, rather than hang, if the chain produces no block for this long.
const WATCHDOG_S = Number(process.env.WATCHDOG_S ?? 60);
// Abort if transactions are in flight but none completes for this long: Besu can
// drop an accepted transaction from its pool, and every later nonce of that
// sender then waits for the gap forever while blocks keep coming.
const STALL_S = Number(process.env.STALL_S ?? 60);

const OUT_DIR = path.join(__dirname, 'results');
const CSV = path.join(OUT_DIR, 'throughput.csv');
const TXCSV = path.join(OUT_DIR, 'throughput-txs.csv');
const HEADER =
    'iso,network,chainId,workload,experiment,blockPeriodS,target,maxInflight,' +
    'submitted,mined,errors,durationS,achievedTps,latMinMs,latMedMs,latP95Ms,latMaxMs,' +
    'firstBlock,lastBlock,blocksUsed,avgTxPerBlock,avgGasPerBlock,gasLimit,params\n';
const TXHEADER = 'iso,workload,i,submitMs,minedMs,latencyMs,block,gasUsed,ok\n';

function appendRow(file, header, cols) {
    if (!fs.existsSync(OUT_DIR)) fs.mkdirSync(OUT_DIR, { recursive: true });
    if (!fs.existsSync(file)) fs.writeFileSync(file, header);
    fs.appendFileSync(file, cols.join(',') + '\n');
}

function pct(sorted, p) {
    if (!sorted.length) return 0;
    const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
    return sorted[idx];
}
function stats(arr) {
    const s = [...arr].sort((a, b) => a - b);
    return {
        min: s[0] ?? 0,
        med: pct(s, 50),
        p95: pct(s, 95),
        max: s[s.length - 1] ?? 0,
    };
}

function keyHash(address) {
    return ethers.keccak256(
        ethers.AbiCoder.defaultAbiCoder().encode(['address'], [address])
    );
}

// Fully specified tx fields: an explicit gasLimit avoids estimation, and on the
// free-gas consortium gasPrice 0 avoids fee RPCs. The in-process / local Hardhat
// network has a base fee, so it keeps the default fee fields (trial runs).
function txFields(gasLimit) {
    return network.name === 'besu' ? { gasLimit, gasPrice: 0 } : { gasLimit };
}

/** Send one certificate-set write with an explicit nonce (pipelined). */
async function sendSet(subject, issuerContract, issuerWallet, entries, nonce) {
    const { tx } = await sendCertificateSet(
        subject, issuerContract, issuerWallet, entries, { nonce, ...txFields(GAS_LIMIT_OP) }
    );
    return tx;
}

/**
 * Open-loop streaming driver. `makeAndSend(i)` must send tx #i (assigning its own
 * nonce) and resolve to the pending tx. Keeps up to MAX_INFLIGHT in flight until
 * TARGET have been submitted, awaits all, and records per-tx submit/mined times.
 * Returns { records, t0 } where each record is {i, submitMs, minedMs, latencyMs,
 * block, gasUsed, ok}. Times are ms relative to t0 (first submit).
 */
async function stream(makeAndSend, count = TARGET, maxInflight = MAX_INFLIGHT) {
    const records = [];
    let submitted = 0;
    const inflight = new Set();
    const t0 = performance.now();
    let lastProgress = Date.now();

    const launch = i => {
        const submitMs = performance.now() - t0;
        const p = (async () => {
            const tx = await makeAndSend(i);
            const rc = await tx.wait();
            const minedMs = performance.now() - t0;
            records.push({
                i, submitMs, minedMs, latencyMs: minedMs - submitMs,
                block: rc.blockNumber, gasUsed: Number(rc.gasUsed), ok: rc.status === 1,
            });
        })().catch(err => {
            const minedMs = performance.now() - t0;
            records.push({
                i, submitMs, minedMs, latencyMs: minedMs - submitMs,
                block: -1, gasUsed: 0, ok: false, err: err.shortMessage || err.message,
            });
        }).finally(() => { inflight.delete(p); lastProgress = Date.now(); });
        inflight.add(p);
    };

    while (submitted < count || inflight.size) {
        while (submitted < count && inflight.size < maxInflight) launch(submitted++);
        if (!inflight.size) continue;
        let timer;
        const tick = new Promise(r => { timer = setTimeout(r, 5000); });
        await Promise.race([...inflight, tick]);
        clearTimeout(timer);
        if (inflight.size && Date.now() - lastProgress > STALL_S * 1000) {
            console.error(`[!] stall: ${inflight.size} txs pending, none completed for ${STALL_S}s ` +
                `(${records.length}/${count} done); aborting`);
            process.exit(3);
        }
    }
    return { records, t0 };
}

/**
 * Abort the process if the chain stops producing blocks for WATCHDOG_S seconds
 * (e.g. a consensus stall), instead of waiting on receipts forever. Returns a
 * function that stops the watchdog.
 */
function startWatchdog() {
    let last = -1;
    let lastChange = Date.now();
    const timer = setInterval(async () => {
        try {
            const n = await ethers.provider.getBlockNumber();
            if (n !== last) { last = n; lastChange = Date.now(); return; }
        } catch { /* a failed poll counts as no progress */ }
        if (Date.now() - lastChange > WATCHDOG_S * 1000) {
            console.error(`[!] watchdog: no new block for ${WATCHDOG_S}s (stuck at #${last}); aborting`);
            process.exit(2);
        }
    }, 5000);
    timer.unref();
    return () => clearInterval(timer);
}

/** Wait until IDLE_BLOCKS consecutive blocks are empty and on time. */
async function waitForIdle(blockPeriodS) {
    const deadline = Date.now() + 10 * 60 * 1000;
    let streak = 0;
    let prev = await ethers.provider.getBlock('latest');
    console.log(`[*] waiting for ${IDLE_BLOCKS} consecutive empty blocks before measuring ...`);
    while (streak < IDLE_BLOCKS) {
        if (Date.now() > deadline) throw new Error('chain did not settle within 10 minutes');
        await new Promise(r => setTimeout(r, 500));
        const blk = await ethers.provider.getBlock('latest');
        if (!blk || blk.number === prev.number) continue;
        const onTime = blk.timestamp - prev.timestamp <= 2 * Math.max(1, blockPeriodS);
        streak = blk.transactions.length === 0 && onTime && blk.number === prev.number + 1 ? streak + 1 : 0;
        prev = blk;
    }
    console.log(`[*] chain idle at #${prev.number}`);
}

/** Scan blocks firstBlock..lastBlock and return per-block tx counts + gas. */
async function scanBlocks(firstBlock, lastBlock) {
    let txTotal = 0, gasTotal = 0, blocks = 0;
    for (let b = firstBlock; b <= lastBlock; b++) {
        const blk = await ethers.provider.getBlock(b);
        if (!blk) continue;
        blocks++;
        txTotal += blk.transactions.length;
        gasTotal += Number(blk.gasUsed);
    }
    return {
        blocks,
        avgTxPerBlock: blocks ? txTotal / blocks : 0,
        avgGasPerBlock: blocks ? gasTotal / blocks : 0,
    };
}

/** Median block period from the last few blocks (sanity / reporting). */
async function measureBlockPeriod() {
    const head = await ethers.provider.getBlockNumber();
    const n = Math.min(10, head);
    if (n < 2) return 0;
    const ts = [];
    for (let b = head - n + 1; b <= head; b++) {
        const blk = await ethers.provider.getBlock(b);
        if (blk) ts.push(Number(blk.timestamp));
    }
    const deltas = [];
    for (let i = 1; i < ts.length; i++) deltas.push(ts[i] - ts[i - 1]);
    return stats(deltas).med;
}

function recordSummary(experiment, blockPeriodS, agg, params = {}) {
    appendRow(CSV, HEADER, [
        new Date().toISOString(),
        network.name,
        network.config.chainId ?? '-',
        WORKLOAD,
        experiment,
        blockPeriodS,
        TARGET,
        MAX_INFLIGHT,
        agg.submitted,
        agg.mined,
        agg.errors,
        agg.durationS.toFixed(3),
        agg.achievedTps.toFixed(2),
        agg.lat.min.toFixed(1),
        agg.lat.med.toFixed(1),
        agg.lat.p95.toFixed(1),
        agg.lat.max.toFixed(1),
        agg.firstBlock,
        agg.lastBlock,
        agg.blocksUsed,
        agg.avgTxPerBlock.toFixed(2),
        agg.avgGasPerBlock.toFixed(0),
        GAS_LIMIT_OP,
        JSON.stringify(params).replaceAll(',', ';'),
    ]);
}

async function main() {
    const bp = await measureBlockPeriod();
    const stopWatchdog = startWatchdog();
    console.log(`network=${network.name} chainId=${network.config.chainId} ` +
        `workload=${WORKLOAD} target=${TARGET} inflight=${MAX_INFLIGHT} blockPeriod~${bp}s`);

    // Besu's eth_estimateGas under-estimates calls that DELEGATECALL (all T-REX
    // proxies): the EVM's 63/64 gas-forwarding rule means the estimate is a hair
    // too low, so the inner call runs out of gas while the outer frame still has
    // some left -> the tx reverts with gasUsed < gasLimit. Buffer every estimate
    // used during setup. The streamed measurement txs pass an explicit gasLimit,
    // so they bypass estimation and are unaffected by this.
    if (network.name !== 'hardhat') {
        const _estimate = ethers.provider.estimateGas.bind(ethers.provider);
        const GAS_CAP = 29_000_000n;
        ethers.provider.estimateGas = async tx => {
            const est = await _estimate(tx);
            const buffered = (est * 3n) / 2n + 50_000n; // 1.5x + fixed pad
            return buffered > GAS_CAP ? GAS_CAP : buffered;
        };
    }

    const signers = await ethers.getSigners();
    if (signers.length < 3) throw new Error('need >=3 funded signers');

    // Multi-endpoint streaming: submit the load across ALL validators' RPC
    // endpoints (BESU_RPC_NODES, comma-separated) so every rotating QBFT proposer
    // has transactions in its own mempool. Submitting to a single node leaves the
    // other proposers building empty blocks (mempool-propagation lag) and QBFT
    // round-changing under load, which throttles sustained throughput. Falls back
    // to the single BESU_RPC if the list is unset.
    const NODE_URLS = (process.env.BESU_RPC_NODES || process.env.BESU_RPC || 'http://127.0.0.1:8545')
        .split(',').map(s => s.trim()).filter(Boolean);
    const providers = NODE_URLS.map(u => {
        const p = new ethers.JsonRpcProvider(u);
        p.pollingInterval = 400; // default 4s would lag receipt detection on a 2s chain
        return p;
    });
    const MNEMONIC = process.env.BESU_MNEMONIC
        || 'test test test test test test test test test test test junk';
    // A funded signer as a raw wallet bound to a specific node (same key as
    // ethers.getSigners()[accountIndex], derived from the genesis mnemonic).
    const rawWallet = (accountIndex, nodeIndex) => new ethers.Wallet(
        ethers.HDNodeWallet.fromPhrase(MNEMONIC, undefined, `m/44'/60'/0'/0/${accountIndex}`).privateKey,
        providers[nodeIndex % providers.length]
    );
    console.log(`[*] streaming across ${providers.length} RPC endpoint(s): ${NODE_URLS.join(', ')}`);

    // ---- workload-specific setup + a per-tx sender ----------------------
    let makeAndSend;          // (i) => pending tx (E-TPS)
    let sendOne;              // (n) => pending tx, explicit nonce (E-LAT)

    if (WORKLOAD === 'transfer') {
        // 0-value self-transfers spread across all funded signers, each bound to a
        // node (round-robin) so submission reaches every proposer's mempool.
        const wallets = signers.map((_, a) => rawWallet(a, a));
        const base = await Promise.all(
            wallets.map(w => w.provider.getTransactionCount(w.address, 'pending'))
        );
        const nonces = base.slice();
        makeAndSend = i => {
            const a = i % wallets.length;
            const w = wallets[a];
            return w.sendTransaction({ to: w.address, value: 0, nonce: nonces[a]++, gasLimit: 21000, gasPrice: 0 });
        };
        main._latProvider = wallets[0].provider;
        main._latAddress = wallets[0].address;
        sendOne = n => wallets[0].sendTransaction({ to: wallets[0].address, value: 0, nonce: n, gasLimit: 21000, gasPrice: 0 });
    } else if (CERT_WORKLOADS.includes(WORKLOAD)) {
        // Full suite + N independent trusted ClaimIssuers ("institutions"), each
        // signing from its own account (signers[2+j]), so issuance is NOT
        // serialised on a single nonce -> the aggregate submission can fill blocks
        // to the gas ceiling, and E-TPS measures the consortium's capacity rather
        // than one client's send rate.
        console.log('[*] deploying TREX suite on the consortium ...');
        const suite = await deployFullTREXSuiteFixture();
        const { deployerWallet, identityFactory, trustedIssuersRegistry } = suite;

        // Reserve signers 0 (deployer) and 1 (agent). `update` also needs a
        // distinct subject-owner account per issuer -> 2 signers per issuer.
        const perIssuer = WORKLOAD === 'update' ? 2 : 1;
        const N = Math.max(1, Math.min(N_ISSUERS, Math.floor((signers.length - 2) / perIssuer)));
        if (N < N_ISSUERS) {
            console.warn(`[!] N_ISSUERS capped at ${N} (have ${signers.length} funded signers)`);
        }
        console.log(`[*] onboarding ${N} parallel issuers ...`);
        const issuers = [];
        for (let j = 0; j < N; j++) {
            const wallet = signers[2 + j];
            const { claimIssuerContract } = await deployClaimIssuer(
                trustedIssuersRegistry, wallet, deployerWallet
            );
            issuers.push({ wallet, ci: claimIssuerContract, sent: 0 });
        }
        // Bind each issuer to a node (round-robin); nonces are assigned per issuer
        // from a snapshot taken on THAT node.
        const snapshotNonces = async () => {
            for (const iss of issuers) {
                iss.baseNonce = await iss.provider.getTransactionCount(iss.wallet.address, 'pending');
                iss.sent = 0;
            }
        };
        for (let j = 0; j < issuers.length; j++) {
            issuers[j].sendWallet = rawWallet(2 + j, j);
            issuers[j].provider = issuers[j].sendWallet.provider;
        }
        const nextNonce = iss => iss.baseNonce + (iss.sent++);
        // A subject's contract handle bound to its issuer's sending wallet.
        const bindSubject = (address, iss) => new ethers.Contract(address, Identity.abi, iss.sendWallet);

        if (WORKLOAD === 'update') {
            // One subject per issuer, owned by signers[2+N+j], with the issuer's
            // CLAIM key authorised and a first certificate already written; every
            // measured tx is a same-size rewrite (a correction) of that set.
            for (let j = 0; j < N; j++) {
                const owner = signers[2 + N + j];
                const subject = await deployIdentity(identityFactory, owner.address, `subject-${j}`, deployerWallet);
                await addKeyToIdentity(subject, owner, issuers[j].wallet, 3, 1);
                const { tx } = await sendCertificateSet(subject, issuers[j].ci, issuers[j].wallet, [certificateEntry(`u${j}-init`)]);
                await tx.wait();
                issuers[j].subject = bindSubject(await subject.getAddress(), issuers[j]);
            }
            await snapshotNonces();
            makeAndSend = i => {
                const iss = issuers[i % N];
                return sendSet(iss.subject, iss.ci, iss.sendWallet, [certificateEntry(`u${i}`)], nextNonce(iss));
            };
            sendOne = n => sendSet(
                issuers[0].subject, issuers[0].ci, issuers[0].sendWallet, [certificateEntry(`ulat${n}`)], n
            );
        } else {
            // issue / issue-next: TARGET distinct identities for E-TPS (identity i
            // belongs to issuer i % N) plus LAT_REPS for E-LAT (issuer 0).
            const total = TARGET + LAT_REPS;
            const owners = Array.from({ length: total }, () => ethers.Wallet.createRandom().address);
            const issuerOf = i => (i < TARGET ? issuers[i % N] : issuers[0]);
            const deployer = rawWallet(0, 0);
            const factory = identityFactory.connect(deployer);
            let deployerNonce = await deployer.provider.getTransactionCount(deployer.address, 'pending');
            console.log(`[*] creating ${total} student identities (pipelined) ...`);
            const created = await stream(i => factory.createIdentityWithManagementKeys(
                owners[i], `student-${Date.now()}-${i}`, [keyHash(issuerOf(i).wallet.address)],
                { nonce: deployerNonce++, ...txFields(GAS_LIMIT_IDENTITY) }
            ), total, Math.min(MAX_INFLIGHT, SETUP_INFLIGHT_PER_SENDER, SETUP_INFLIGHT));
            const failed = created.records.filter(r => !r.ok).length;
            if (failed) {
                const sample = created.records.find(r => !r.ok);
                throw new Error(`${failed} identity creations failed; first: ${sample.err}`);
            }
            const subjects = [];
            for (let i = 0; i < total; i++) {
                subjects.push(bindSubject(await identityFactory.getIdentity(owners[i]), issuerOf(i)));
            }

            const first = i => [certificateEntry(`i${i}-0`)];
            if (WORKLOAD === 'issue-next') {
                // Give every identity its first certificate before measuring.
                await snapshotNonces();
                console.log(`[*] writing first certificates to ${total} identities (setup) ...`);
                const setup = await stream(i => {
                    const iss = issuerOf(i);
                    return sendSet(subjects[i], iss.ci, iss.sendWallet, first(i), nextNonce(iss));
                }, total, Math.min(MAX_INFLIGHT, SETUP_INFLIGHT));
                const setupFailed = setup.records.filter(r => !r.ok).length;
                if (setupFailed) throw new Error(`${setupFailed} first-certificate writes failed`);
            }
            const entriesFor = i => (WORKLOAD === 'issue'
                ? first(i)
                : [...first(i), certificateEntry(`i${i}-1`)]);

            await snapshotNonces();
            makeAndSend = i => {
                const iss = issuerOf(i);
                return sendSet(subjects[i], iss.ci, iss.sendWallet, entriesFor(i), nextNonce(iss));
            };
            // E-LAT: sequential, on the reserved identities; n is issuer 0's nonce.
            let latIndex = TARGET;
            sendOne = n => {
                const i = latIndex++;
                return sendSet(subjects[i], issuers[0].ci, issuers[0].sendWallet, entriesFor(i), n);
            };
        }
        console.log(`[*] ${N} issuers ready (workload ${WORKLOAD})`);
        main._latProvider = issuers[0].provider;
        main._latAddress = issuers[0].wallet.address;
    } else {
        throw new Error(`unknown WORKLOAD=${WORKLOAD} (use issue|issue-next|update|transfer)`);
    }

    // ====================================================================
    // E-TPS: sustained streaming throughput
    // ====================================================================
    await waitForIdle(bp);
    console.log(`[*] E-TPS: streaming ${TARGET} ${WORKLOAD} txs (<=${MAX_INFLIGHT} in flight) ...`);
    const { records } = await stream(makeAndSend);
    for (const r of records) {
        appendRow(TXCSV, TXHEADER, [
            new Date().toISOString(), WORKLOAD, r.i,
            r.submitMs.toFixed(1), r.minedMs.toFixed(1), r.latencyMs.toFixed(1),
            r.block, r.gasUsed, r.ok ? 1 : 0,
        ]);
    }
    const ok = records.filter(r => r.ok);
    const errors = records.length - ok.length;
    const mined = ok.length;
    const minedBlocks = ok.map(r => r.block).filter(b => b >= 0);
    const firstBlock = minedBlocks.length ? Math.min(...minedBlocks) : 0;
    const lastBlock = minedBlocks.length ? Math.max(...minedBlocks) : 0;
    // Sustained window: first submit -> last mined.
    const firstSubmit = Math.min(...records.map(r => r.submitMs));
    const lastMined = Math.max(...ok.map(r => r.minedMs));
    const durationS = Math.max(1e-6, (lastMined - firstSubmit) / 1000);
    const blk = await scanBlocks(firstBlock, lastBlock);
    const tpsAgg = {
        submitted: records.length,
        mined,
        errors,
        durationS,
        achievedTps: mined / durationS,
        lat: stats(ok.map(r => r.latencyMs)), // loaded latency (includes queueing)
        firstBlock, lastBlock,
        blocksUsed: blk.blocks,
        avgTxPerBlock: blk.avgTxPerBlock,
        avgGasPerBlock: blk.avgGasPerBlock,
    };
    recordSummary('E-TPS', bp, tpsAgg, { note: 'loaded latency incl. queueing' });
    console.log(
        `[✓] E-TPS: mined ${mined}/${records.length} (${errors} err) in ${durationS.toFixed(1)}s ` +
        `-> ${tpsAgg.achievedTps.toFixed(1)} tx/s | ${blk.avgTxPerBlock.toFixed(1)} tx/block, ` +
        `${(blk.avgGasPerBlock / 1e6).toFixed(1)}M gas/block across blocks ${firstBlock}..${lastBlock}`
    );
    if (errors) {
        const sample = records.find(r => !r.ok && r.err);
        if (sample) console.warn(`    [!] first error: ${sample.err}`);
    }

    // ====================================================================
    // E-LAT: unloaded end-to-end issuance latency (sequential)
    // ====================================================================
    console.log(`[*] E-LAT: ${LAT_REPS} sequential ${WORKLOAD} txs (unloaded) ...`);
    // Resolve a fresh nonce base now that E-TPS advanced the sender.
    const n0 = await main._latProvider.getTransactionCount(main._latAddress, 'pending');
    const latencies = [];
    for (let r = 0; r < LAT_REPS; r++) {
        const t0 = performance.now();
        const tx = await sendOne(n0 + r);
        await tx.wait();
        latencies.push(performance.now() - t0);
    }
    const latAgg = {
        submitted: LAT_REPS, mined: LAT_REPS, errors: 0,
        durationS: latencies.reduce((a, b) => a + b, 0) / 1000,
        achievedTps: 0,
        lat: stats(latencies),
        firstBlock: 0, lastBlock: 0, blocksUsed: 0, avgTxPerBlock: 0, avgGasPerBlock: 0,
    };
    recordSummary('E-LAT', bp, latAgg, { note: 'unloaded sequential' });
    console.log(
        `[✓] E-LAT: min ${latAgg.lat.min.toFixed(0)} / median ${latAgg.lat.med.toFixed(0)} / ` +
        `p95 ${latAgg.lat.p95.toFixed(0)} / max ${latAgg.lat.max.toFixed(0)} ms (block period ~${bp}s)`
    );

    // Raw providers poll for blocks; release them so the process can exit.
    stopWatchdog();
    for (const p of providers) p.destroy();

    console.log(`\nDone. Summary -> ${CSV}  (per-tx -> ${TXCSV})`);
}

main().catch(err => {
    console.error(err);
    process.exitCode = 1;
});
