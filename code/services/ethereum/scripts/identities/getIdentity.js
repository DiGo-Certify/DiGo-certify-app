const { ethers } = require('ethers');
const {
    contracts: { Identity }
} = require('@onchain-id/solidity');
async function getIdentity(address, identityFactory, signer = identityFactory.runner) {
    try {
        console.log('[!] Getting identity for wallet with address:', address);
        const identity = await identityFactory.getIdentity(address);

        if (identity !== ethers.ZeroAddress) {
            console.log('[✓] Identity found:', identity);

            const identityContract = new ethers.ContractFactory(
                Identity.abi,
                Identity.bytecode,
                signer
            );

            return new ethers.Contract(
                identity,
                identityContract.interface.fragments,
                signer
            );
        } else {
            return null;
        }
    } catch (error) {
        console.error('[X] Error getting identity:', error);
        return null;
    }
}

module.exports = { getIdentity };
