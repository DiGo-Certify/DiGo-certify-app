import React, { useState } from 'react';
import { Alert, StyleSheet, View } from 'react-native';
import { Appbar, Button, IconButton, Text } from 'react-native-paper';
import { router } from 'expo-router';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system';

import Background from '@/components/Background';
import FormField from '@/components/FormField';
import HeaderImage from '@/components/HeaderImage';
import Colors from '@/constants/colors';
import Images from '@/constants/images';
import { STORAGE_KEYS } from '@/constants/app';
import * as SecureStore from 'expo-secure-store';
import { revokeCertificate } from '@/services/blockchain';
import { validateWalletAddress } from '@/utils/validation';

/**
 * Revoke one certificate. The certificate can be given as its link (with or
 * without its salt), as an uploaded file, or only as its unsalted digest
 * (SHA-256 of the link text or of the file): the salt is recomputed with the
 * institution's salt key. The student's wallet is optional; without it, every
 * identity this institution ever certified is searched on-chain.
 */
const RevokeCertificateScreen = () => {
    const [studentWallet, setStudentWallet] = useState('');
    const [certificate, setCertificate] = useState('');
    const [file, setFile] = useState(null);
    const [salt, setSalt] = useState('');
    const [isLoading, setIsLoading] = useState(false);

    const handleCertificateChange = value => {
        setCertificate(value);
        if (file) setFile(null);
    };

    const handlePickFile = async () => {
        try {
            const result = await DocumentPicker.getDocumentAsync({ type: '*/*', copyToCacheDirectory: true });
            if (result.canceled) return;
            const { uri, name } = result.assets[0];
            const contents = await FileSystem.readAsStringAsync(uri, { encoding: FileSystem.EncodingType.Base64 });
            setFile({ name, contents });
            setCertificate(name);
        } catch (error) {
            Alert.alert('Error', 'Could not read the selected file');
        }
    };

    const handleRevoke = async () => {
        if (studentWallet.trim()) {
            const walletError = validateWalletAddress(studentWallet.trim());
            if (walletError) {
                Alert.alert('Invalid Wallet', walletError);
                return;
            }
        }
        if (!certificate.trim()) {
            Alert.alert('Missing Certificate', 'Give the certificate link, a file, or its unsalted digest.');
            return;
        }

        try {
            setIsLoading(true);
            const storedWallet = await SecureStore.getItemAsync(STORAGE_KEYS.WALLET);
            const issuerWallet = storedWallet ? JSON.parse(storedWallet) : null;
            const { revoked } = await revokeCertificate({
                issuerWallet,
                receiverWalletAddress: studentWallet.trim() || null,
                certificate: file ? file.contents : certificate.trim(),
                salt: salt.trim() || null,
                kind: file ? 'file' : 'link',
            });
            Alert.alert(
                'Certificate Revoked',
                revoked > 1 ? `The certificate was revoked on ${revoked} identities.` : 'The certificate was revoked.'
            );
            router.back();
        } catch (error) {
            Alert.alert('Revocation Failed', error.message);
        } finally {
            setIsLoading(false);
        }
    };

    return (
        <Background
            noScroll
            headerStyle={styles.backgroundHeader}
            header={
                <View style={styles.header}>
                    <Appbar.Header style={styles.appbarHeader} statusBarHeight={0}>
                        <Appbar.BackAction onPress={() => router.back()} />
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
                        value={studentWallet}
                        onChange={setStudentWallet}
                        autoCapitalize="none"
                        placeholder="0x... (leave empty to search on-chain)"
                    />
                    <FormField
                        label="Certificate"
                        icon="certificate"
                        value={certificate}
                        onChange={handleCertificateChange}
                        autoCapitalize="none"
                        placeholder="Link, or unsalted digest 0x..."
                        outSideIconComponent={
                            <IconButton icon="file-upload" iconColor="black" size={24} onPress={handlePickFile} />
                        }
                    />
                    <FormField
                        label="Salt (optional)"
                        icon="key"
                        value={salt}
                        onChange={setSalt}
                        autoCapitalize="none"
                        placeholder="0x... (recomputed from the salt key if empty)"
                    />
                    <Button
                        mode="contained"
                        icon="close-octagon"
                        loading={isLoading}
                        disabled={isLoading}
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
