import React, { useReducer, useState } from 'react';
import { Alert, StyleSheet, View } from 'react-native';
import { Appbar, Button, IconButton, Text } from 'react-native-paper';
import { router, useNavigation } from 'expo-router';
import * as DocumentPicker from 'expo-document-picker';
import { File } from 'expo-file-system';

import Background from '@/components/Background';
import FormField from '@/components/FormField';
import HeaderImage from '@/components/HeaderImage';
import Colors from '@/constants/colors';
import Images from '@/constants/images';
import { useSession } from '@/contexts/SessionContext';
import { revokeCertificate } from '@/services/blockchain';
import { isDigest, parseCertificateInput } from '@/services/ethereum/scripts/claims/certificateSet';
import { validateUrl, validateWalletAddress } from '@/utils/validation';

const initialForm = {
    studentAddress: '',
    certificate: { kind: 'link', value: '' },
    salt: '',
};

function reduce(form, action) {
    switch (action.type) {
        case 'studentAddressChanged':
            return { ...form, studentAddress: action.value };
        case 'certificateChanged':
            return { ...form, certificate: action.certificate };
        case 'saltChanged':
            return { ...form, salt: action.value };
        default:
            return form;
    }
}

function validate({ studentAddress, certificate, salt }) {
    if (studentAddress) {
        const walletError = validateWalletAddress(studentAddress);
        if (walletError) return walletError;
    }

    if (!certificate.value || (certificate.kind === 'link' && validateUrl(certificate.value))) {
        return 'Enter a valid certificate URL, upload a file, or provide its 0x-prefixed SHA-256 digest.';
    }

    const embeddedSalt = certificate.kind === 'link' && parseCertificateInput(certificate.value).salt;
    if (salt && !embeddedSalt && !isDigest(salt)) {
        return 'Enter a 0x-prefixed 32-byte salt.';
    }

    return null;
}

/**
 * Revoke one certificate. The certificate can be given as its link (with or
 * without its salt), as an uploaded file, or only as its unsalted digest
 * (SHA-256 of the link text or of the file): the salt is recomputed with the
 * institution's salt key. The student's wallet is optional; without it, every
 * identity this institution ever certified is searched on-chain.
 */
const RevokeCertificateScreen = () => {
    const { connectedAddress } = useSession();
    const navigation = useNavigation();
    const [form, dispatch] = useReducer(reduce, initialForm);
    const [status, setStatus] = useState('idle');
    const { studentAddress, certificate, salt } = form;
    const isBusy = status !== 'idle';

    const handleCertificateChange = value => {
        dispatch({
            type: 'certificateChanged',
            certificate: { kind: isDigest(value) ? 'digest' : 'link', value },
        });
    };

    const handlePickFile = async () => {
        setStatus('pickingFile');
        try {
            const result = await DocumentPicker.getDocumentAsync({ type: '*/*', copyToCacheDirectory: true });
            if (result.canceled) return;
            const { uri, name } = result.assets[0];
            const value = await new File(uri).base64();
            if (!value) {
                Alert.alert('Error', 'Could not read the selected file');
                return;
            }
            dispatch({ type: 'certificateChanged', certificate: { kind: 'file', name, value } });
        } catch {
            Alert.alert('Error', 'Could not read the selected file');
        } finally {
            setStatus('idle');
        }
    };

    const handleRevoke = async () => {
        const address = studentAddress.trim() || null;
        const { kind } = certificate;
        const value = kind === 'file' ? certificate.value : certificate.value.trim();
        const suppliedSalt = kind === 'digest' ? null : salt.trim() || null;
        const error = validate({ studentAddress: address, certificate: { kind, value }, salt: suppliedSalt });
        if (error) {
            Alert.alert('Validation Error', error);
            return;
        }

        setStatus('revoking');
        try {
            const { revoked } = await revokeCertificate({
                issuerWallet: { address: connectedAddress },
                receiverWalletAddress: address,
                certificate: value,
                salt: suppliedSalt,
                // The service recognizes a digest in the text input it calls 'link'.
                kind: kind === 'file' ? 'file' : 'link',
            });
            if (!navigation.isFocused()) return;

            Alert.alert(
                'Certificate Revoked',
                revoked > 1 ? `The certificate was revoked on ${revoked} identities.` : 'The certificate was revoked.'
            );
            router.back();
        } catch (error) {
            if (navigation.isFocused()) Alert.alert('Revocation Failed', error.message);
        } finally {
            setStatus('idle');
        }
    };

    return (
        <Background
            noScroll
            headerStyle={styles.backgroundHeader}
            header={
                <View style={styles.header}>
                    <Appbar.Header style={styles.appbarHeader} statusBarHeight={0}>
                        <Appbar.BackAction disabled={isBusy} onPress={() => router.back()} />
                        <Appbar.Content title="Revoke Certificate" titleStyle={styles.headerTitle} />
                    </Appbar.Header>
                    <View style={styles.headerImageContainer}>
                        <HeaderImage imageSource={Images.splashScreenImage} />
                    </View>
                </View>
            }
            body={
                <View style={styles.container}>
                    <Text style={styles.title}>Revoke Student Certificate</Text>
                    <FormField
                        label="Student Wallet Address (optional)"
                        icon="wallet"
                        value={studentAddress}
                        onChange={value => dispatch({ type: 'studentAddressChanged', value })}
                        disabled={isBusy}
                        autoCapitalize="none"
                        placeholder="0x... (leave empty to search on-chain)"
                    />
                    <FormField
                        label="Certificate"
                        icon="certificate"
                        value={certificate.kind === 'file' ? certificate.name : certificate.value}
                        onChange={handleCertificateChange}
                        disabled={isBusy}
                        autoCapitalize="none"
                        placeholder="Link, or unsalted digest 0x..."
                        outSideIconComponent={
                            <IconButton
                                icon="file-upload"
                                accessibilityLabel="Upload a certificate file"
                                iconColor="black"
                                size={24}
                                disabled={isBusy}
                                onPress={handlePickFile}
                            />
                        }
                    />
                    <FormField
                        label="Salt (optional)"
                        icon="key"
                        value={salt}
                        onChange={value => dispatch({ type: 'saltChanged', value })}
                        disabled={isBusy || certificate.kind === 'digest'}
                        autoCapitalize="none"
                        placeholder="0x... (recomputed from the salt key if empty)"
                    />
                    <Button
                        mode="contained"
                        icon="close-octagon"
                        loading={status === 'revoking'}
                        disabled={isBusy}
                        onPress={handleRevoke}
                        style={styles.button}
                        buttonColor={Colors.error || '#D32F2F'}
                    >
                        Revoke Certificate
                    </Button>
                </View>
            }
        />
    );
};

const styles = StyleSheet.create({
    backgroundHeader: {
        height: 250,
        minHeight: 250,
    },
    header: {
        width: '100%',
        backgroundColor: Colors.backgroundColor,
    },
    appbarHeader: {
        width: '100%',
        backgroundColor: Colors.backgroundColor,
    },
    headerTitle: {
        fontFamily: 'Poppins-SemiBold',
        color: Colors.primary,
    },
    headerImageContainer: {
        alignItems: 'center',
        marginVertical: 8,
    },
    container: {
        width: '100%',
        paddingHorizontal: 20,
        gap: 18,
        paddingTop: 24,
    },
    title: {
        fontFamily: 'Poppins-Bold',
        fontSize: 24,
        color: Colors.black,
        textAlign: 'center',
    },
    button: {
        borderRadius: 10,
        marginTop: 12,
    },
});

export default RevokeCertificateScreen;
