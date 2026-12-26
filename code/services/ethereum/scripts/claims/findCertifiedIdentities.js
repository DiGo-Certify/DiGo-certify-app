const { ethers } = require('ethers');
const {
    contracts: { Identity },
} = require('@onchain-id/solidity');
const { CLAIM_TOPICS_OBJ } = require('./claimTopics');

/**
 * Find every student identity on which `issuerAddress` has written a
 * CERTIFICATE claim, from the chain alone.
 *
 * ERC-735's ClaimAdded event indexes both the claim topic and the issuer, so
 * one log query over all contracts returns every identity the institution
 * ever certified. An institution that has lost its own records can therefore
 * rebuild its digest -> identity index, and revoke a certificate knowing only
 * its (unsalted) digest. Identities whose claim was later removed are included;
 * callers read the current claim to see what is still there.
 *
 * @param {ethers.Provider} provider
 * @param {string} issuerAddress the institution's ClaimIssuer (or identity proxy)
 * @param {ethers.ContractRunner} runner signer or provider for the returned contracts
 * @param {number|string} fromBlock first block to search (e.g. the registry's deployment block)
 * @returns {Promise<ethers.Contract[]>} Identity contracts, one per distinct identity
 */
async function findCertifiedIdentities(provider, issuerAddress, runner = provider, fromBlock = 0) {
    const iface = new ethers.Interface(Identity.abi);
    const claimAdded = iface.getEvent('ClaimAdded');
    const logs = await provider.getLogs({
        fromBlock,
        toBlock: 'latest',
        topics: [
            claimAdded.topicHash,
            null, // claimId
            ethers.zeroPadValue(ethers.toBeHex(BigInt(ethers.id(CLAIM_TOPICS_OBJ.CERTIFICATE))), 32),
            ethers.zeroPadValue(issuerAddress, 32),
        ],
    });
    const addresses = [...new Set(logs.map(log => ethers.getAddress(log.address)))];
    return addresses.map(address => new ethers.Contract(address, Identity.abi, runner));
}

module.exports = { findCertifiedIdentities };
