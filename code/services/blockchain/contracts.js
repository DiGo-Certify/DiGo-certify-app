import { getContractAt, getWallet, jsonRpcProvider } from '../ethereum/scripts/utils/ethers';
import config from '../../config.json';

let signer = null;

export function getSigner() {
    if (!signer) {
        signer = getWalletFromPrivateKey(config.deployer.privateKey);
    }

    return signer;
}

export function getProvider() {
    return jsonRpcProvider(config.rpc);
}

export function getIdentityFactory() {
    return getContractAt(config.identityFactory.address, config.identityFactory.abi, getSigner());
}

export function getTrustedIssuerRegistry() {
    return getContractAt(
        config.trex.trustedIssuersRegistry.address,
        config.trex.trustedIssuersRegistry.abi,
        getSigner()
    );
}

export function getCertificateVerifier() {
    return getContractAt(
        config.certificateVerifier.address,
        config.certificateVerifier.abi,
        getProvider()
    );
}

export function getClaimIssuerContract(institution) {
    return getContractAt(institution.address, institution.abi, getSigner());
}

export function getWalletFromPrivateKey(privateKey) {
    // Hardhat can mine consecutive writes before ethers' nonce cache expires.
    const provider = jsonRpcProvider(config.rpc, { cacheTimeout: -1 });
    return getWallet(privateKey, provider);
}

export { getContractAt };
