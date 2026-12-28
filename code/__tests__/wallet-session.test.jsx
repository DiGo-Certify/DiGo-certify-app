import { act, renderHook } from '@testing-library/react-native';
import { useAccount, useAppKit } from '@reown/appkit-react-native';
import * as SecureStore from 'expo-secure-store';
import { SessionProvider, useSession } from '../contexts/SessionContext';
import { STORAGE_KEYS } from '../constants/app';
import { findInstitutionByWallet } from '../services/blockchain/institutions';

jest.mock('@reown/appkit-react-native', () => ({ useAccount: jest.fn(), useAppKit: jest.fn() }));
jest.mock('expo-secure-store', () => ({
    getItemAsync: jest.fn(),
    setItemAsync: jest.fn(),
    deleteItemAsync: jest.fn(),
}));
jest.mock('../services/blockchain/institutions', () => ({ findInstitutionByWallet: jest.fn() }));

const student = '0x0000000000000000000000000000000000000001';
const institution = '0x0000000000000000000000000000000000000002';
const signingWallet = { address: '0x0000000000000000000000000000000000000003', privateKey: 'example-key' };

function connect(address) {
    useAccount.mockReturnValue({ address, isConnected: Boolean(address) });
}

function storeProfile(wallet) {
    SecureStore.getItemAsync.mockImplementation(async key => {
        return JSON.stringify(key === 'wallet' ? wallet : { name: 'Student' });
    });
}

beforeEach(() => {
    jest.resetAllMocks();
    connect(null);
    useAppKit.mockReturnValue({ disconnect: jest.fn().mockResolvedValue(undefined) });
    SecureStore.getItemAsync.mockResolvedValue(null);
    findInstitutionByWallet.mockImplementation(address => address === institution ? { address } : null);
});

test('restores a legacy imported wallet without treating it as connected', async () => {
    // Given
    storeProfile(signingWallet);
    // When
    const { result } = await renderHook(useSession, { wrapper: SessionProvider });

    // Then
    expect(result.current).toMatchObject({
        connectedAddress: null,
        signingAddress: signingWallet.address,
        certificateAddress: signingWallet.address,
        isAdmin: false,
        isGuest: false,
    });
    expect(result.current).not.toHaveProperty('privateKey');
});

test('ignores a legacy address-only record when no wallet is connected', async () => {
    // Given
    storeProfile({ address: institution });
    // When
    const { result } = await renderHook(useSession, { wrapper: SessionProvider });

    // Then
    expect(result.current).toMatchObject({
        connectedAddress: null,
        signingAddress: null,
        certificateAddress: null,
        isAdmin: false,
        isGuest: true,
    });
});

test('keeps the imported signer when the connected wallet changes or disconnects', async () => {
    // Given
    connect(student);
    const { result, rerender } = await renderHook(useSession, { wrapper: SessionProvider });
    expect(result.current.certificateAddress).toBe(student);

    await act(async () => result.current.saveSigningWallet(signingWallet));
    expect(SecureStore.setItemAsync).toHaveBeenCalledWith(
        STORAGE_KEYS.SIGNING_WALLET,
        JSON.stringify(signingWallet)
    );
    expect(result.current).toMatchObject({
        connectedAddress: student,
        signingAddress: signingWallet.address,
        certificateAddress: signingWallet.address,
        isAdmin: false,
    });

    // When
    connect(institution);
    await rerender();
    // Then
    expect(result.current).toMatchObject({
        connectedAddress: institution,
        signingAddress: signingWallet.address,
        certificateAddress: signingWallet.address,
        isAdmin: true,
    });

    // When the external wallet disconnects
    connect(null);
    await rerender();
    // Then
    expect(result.current).toMatchObject({
        connectedAddress: null,
        signingAddress: signingWallet.address,
        isAdmin: false,
    });
    expect(SecureStore.setItemAsync).toHaveBeenCalledTimes(1);
});

test('preserves the previous signer if saving a different one fails', async () => {
    // Given
    storeProfile(signingWallet);
    SecureStore.setItemAsync.mockRejectedValue(new Error('Storage unavailable'));
    const { result } = await renderHook(useSession, { wrapper: SessionProvider });

    // When
    await act(async () => {
        await expect(result.current.saveSigningWallet({ ...signingWallet, address: student }))
            .rejects.toThrow('Storage unavailable');
    });
    // Then
    expect(result.current.signingAddress).toBe(signingWallet.address);
});

test('opening a new connection keeps the existing signing wallet', async () => {
    // Given
    storeProfile(signingWallet);
    const open = jest.fn().mockResolvedValue(undefined);
    useAppKit.mockReturnValue({ open });
    const { result } = await renderHook(useSession, { wrapper: SessionProvider });

    // When
    await act(async () => result.current.connectWallet());

    // Then
    expect(open).toHaveBeenCalledWith({ view: 'Connect' });
    expect(result.current.signingAddress).toBe(signingWallet.address);
    expect(SecureStore.setItemAsync).not.toHaveBeenCalled();
    expect(SecureStore.deleteItemAsync).not.toHaveBeenCalled();
});

test('log out disconnects the live wallet and clears the local signing wallet', async () => {
    // Given
    storeProfile(signingWallet);
    connect(institution);
    const disconnect = jest.fn(async () => connect(null));
    useAppKit.mockReturnValue({ disconnect });
    const { result } = await renderHook(useSession, { wrapper: SessionProvider });

    // When
    await act(async () => result.current.logout());
    // Then
    expect(disconnect).toHaveBeenCalledWith('eip155');
    expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith(STORAGE_KEYS.SIGNING_WALLET);
    expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith(STORAGE_KEYS.USER_INFO);
    expect(result.current).toMatchObject({
        connectedAddress: null,
        signingAddress: null,
        certificateAddress: null,
        isGuest: true,
    });
});
