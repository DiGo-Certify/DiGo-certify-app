import React, { createContext, useContext, useEffect, useState } from 'react';
import { Alert } from 'react-native';
import { useAccount, useAppKit } from '@reown/appkit-react-native';
import * as SecureStore from 'expo-secure-store';

import { STORAGE_KEYS, USER_TYPES } from '@/constants/app';
import { findInstitutionByWallet } from '@/services/blockchain/institutions';

const SessionContext = createContext(null);

const readJson = async key => {
    const value = await SecureStore.getItemAsync(key);
    return value ? JSON.parse(value) : null;
};

const writeJson = (key, value) => SecureStore.setItemAsync(key, JSON.stringify(value));

export function SessionProvider({ children }) {
    const { address, isConnected } = useAccount();
    const { open, disconnect } = useAppKit();
    const connectedAddress = isConnected && address ? address : null;
    const [signingAddress, setSigningAddress] = useState(null);
    const [userInfo, setUserInfoState] = useState(null);
    const [isLoading, setLoading] = useState(true);
    const [error, setError] = useState(null);

    useEffect(() => {
        let mounted = true;

        async function loadSession() {
            try {
                const [storedWallet, storedUserInfo] = await Promise.all([
                    readJson(STORAGE_KEYS.SIGNING_WALLET),
                    readJson(STORAGE_KEYS.USER_INFO),
                ]);

                if (!mounted) return;

                // Older versions used the same storage key for WalletConnect addresses and imported wallets.
                setSigningAddress(storedWallet?.privateKey ? (storedWallet.address ?? null) : null);
                setUserInfoState(storedUserInfo);
            } catch {
                if (mounted) {
                    setError('Failed to initialize app. Please restart the application.');
                }
            } finally {
                if (mounted) {
                    setLoading(false);
                }
            }
        }

        loadSession();

        return () => {
            mounted = false;
        };
    }, []);

    async function saveSigningWallet(wallet) {
        await writeJson(STORAGE_KEYS.SIGNING_WALLET, wallet);
        setSigningAddress(wallet.address);
    }

    async function setUserInfo(nextUserInfo) {
        await writeJson(STORAGE_KEYS.USER_INFO, nextUserInfo);
        setUserInfoState(nextUserInfo);
    }

    async function connectWallet() {
        try {
            await open({ view: 'Connect' });
        } catch {
            Alert.alert('Connection Error', 'Could not open the wallet connection. Please try again.');
        }
    }

    async function logout() {
        if (connectedAddress) await disconnect('eip155');
        await SecureStore.deleteItemAsync(STORAGE_KEYS.SIGNING_WALLET);
        setSigningAddress(null);
        await SecureStore.deleteItemAsync(STORAGE_KEYS.USER_INFO);
        setUserInfoState(null);
    }

    const isGuest = !connectedAddress && !(signingAddress && userInfo);
    const isAdmin = Boolean(findInstitutionByWallet(connectedAddress));
    const userType = isGuest ? USER_TYPES.GUEST : isAdmin ? USER_TYPES.ADMIN : USER_TYPES.DEFAULT;

    const value = {
        connectedAddress,
        signingAddress,
        certificateAddress: signingAddress ?? connectedAddress,
        userInfo,
        userType,
        isAdmin,
        isGuest,
        isLoading,
        error,
        connectWallet,
        saveSigningWallet,
        setUserInfo,
        resetError: () => setError(null),
        logout,
    };

    return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession() {
    const context = useContext(SessionContext);

    if (!context) {
        throw new Error('useSession must be used within a SessionProvider');
    }

    return context;
}
