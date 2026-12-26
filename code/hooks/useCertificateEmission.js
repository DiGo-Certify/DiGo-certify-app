// Custom hook for certificate emission
import { useReducer, useCallback } from 'react';
import { Alert, Share } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import { issueCertificate } from '@/services/blockchain';
import { STORAGE_KEYS } from '@/constants/app';

const ACTIONS = {
    SET_FIELD: 'SET_FIELD',
    SET_LOADING: 'SET_LOADING',
    SET_ERROR: 'SET_ERROR',
    SET_FILE: 'SET_FILE',
    RESET: 'RESET',
};

const initialState = {
    form: {
        walletAddr: '',
        certificateUri: '',
        replaces: '',
    },
    fileInfo: null,
    isLoading: false,
    error: null,
};

function emissionReducer(state, action) {
    switch (action.type) {
        case ACTIONS.SET_FIELD:
            return {
                ...state,
                form: {
                    ...state.form,
                    [action.field]: action.value,
                },
                error: null,
            };
        case ACTIONS.SET_LOADING:
            return {
                ...state,
                isLoading: action.payload,
            };
        case ACTIONS.SET_ERROR:
            return {
                ...state,
                error: action.payload,
                isLoading: false,
            };
        case ACTIONS.SET_FILE:
            return {
                ...state,
                fileInfo: action.payload,
            };
        case ACTIONS.RESET:
            return initialState;
        default:
            return state;
    }
}

// Validation functions
const validateForm = (form, fileInfo) => {
    if (!form.walletAddr) {
        throw new Error('Please fill in all required fields.');
    }

    if (!form.walletAddr.startsWith('0x')) {
        throw new Error('Wallet address must start with 0x');
    }

    if (!form.certificateUri && !fileInfo) {
        throw new Error('Please insert URL or upload the certificate.');
    }
};

// What the student must receive with the certificate: for a link, the link with
// its salt; for a file, the file and its salt. Only the salted digest is on-chain.
function deliveryMessage(result, fileInfo) {
    return result.token
        ? `Certificate link for the student (keep the salt fragment):\n${result.token}`
        : `Salt for the student's file "${fileInfo?.name || 'certificate'}":\n${result.salt}`;
}

const showDelivery = (result, fileInfo) =>
    new Promise(resolve => {
        const message = deliveryMessage(result, fileInfo);
        Alert.alert(
            result.alreadyIssued ? 'Already Issued' : 'Certificate Issued',
            `${result.alreadyIssued ? 'This certificate is already on the student identity; nothing was written.\n\n' : ''}${message}`,
            [
                { text: 'Share', onPress: () => Share.share({ message }).finally(() => resolve()) },
                { text: 'Done', onPress: () => resolve() },
            ],
            { cancelable: true, onDismiss: () => resolve() }
        );
    });

export const useCertificateEmission = () => {
    const [state, dispatch] = useReducer(emissionReducer, initialState);

    const setField = useCallback((field, value) => {
        dispatch({ type: ACTIONS.SET_FIELD, field, value });
    }, []);

    const setFile = useCallback(fileInfo => {
        dispatch({ type: ACTIONS.SET_FILE, payload: fileInfo });
    }, []);

    const emitCertificate = useCallback(async () => {
        try {
            dispatch({ type: ACTIONS.SET_LOADING, payload: true });

            // Validate form
            validateForm(state.form, state.fileInfo);

            const storedWallet = await SecureStore.getItemAsync(STORAGE_KEYS.WALLET);
            const issuerWallet = storedWallet ? JSON.parse(storedWallet) : null;
            const certificateReference = state.fileInfo?.fileContents || state.form.certificateUri;
            const result = await issueCertificate({
                issuerWallet,
                receiverWalletAddress: state.form.walletAddr,
                certificateReference,
                kind: state.fileInfo ? 'file' : 'link',
                replaces: state.form.replaces.trim() || null,
            });

            dispatch({ type: ACTIONS.SET_LOADING, payload: false });
            await showDelivery(result, state.fileInfo);
            dispatch({ type: ACTIONS.RESET });

            return true;
        } catch (error) {
            dispatch({ type: ACTIONS.SET_ERROR, payload: error.message });
            Alert.alert('Error', error.message);
            return false;
        }
    }, [state.form, state.fileInfo]);

    return {
        ...state,
        setField,
        setFile,
        emitCertificate,
    };
};
