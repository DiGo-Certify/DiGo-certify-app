import React, { useReducer, useState } from 'react';
import { View, StyleSheet, ScrollView, Alert, Share } from 'react-native';
import { Appbar, Button, SegmentedButtons, Text } from 'react-native-paper';
import { router, useNavigation } from 'expo-router';
import * as DocumentPicker from 'expo-document-picker';
import { File } from 'expo-file-system';
import Images from '@/constants/images';
import Colors from '@/constants/colors';
import { UI_CONFIG } from '@/constants/app';
import HeaderImage from '@/components/HeaderImage';
import FormField from '@/components/FormField';
import Background from '@/components/Background';
import { useSession } from '@/contexts/SessionContext';
import { issueCertificate } from '@/services/blockchain';
import { unsaltedDigest } from '@/services/ethereum/scripts/claims/certificateSet';
import { validateCertificateForm } from '@/utils/validation';

const initialForm = {
    mode: 'issue',
    studentAddress: '',
    certificate: { kind: 'link', value: '' },
    replaces: '',
};

function reduce(form, action) {
    switch (action.type) {
        case 'modeChanged':
            return { ...form, mode: action.value };
        case 'studentAddressChanged':
            return { ...form, studentAddress: action.value };
        case 'certificateChanged':
            return { ...form, certificate: action.certificate };
        case 'replacementChanged':
            return { ...form, replaces: action.value };
        default:
            return form;
    }
}

function deliveryMessage(result, certificate) {
    return certificate.kind === 'link'
        ? `Certificate link for the student (keep the salt fragment):\n${result.token}`
        : `Salt for the student's file "${certificate.name}":\n${result.salt}`;
}

const EmissionScreen = () => {
    const { connectedAddress } = useSession();
    const navigation = useNavigation();
    const [form, dispatch] = useReducer(reduce, initialForm);
    const [status, setStatus] = useState('idle');
    const [error, setError] = useState(null);
    const [showValidationErrors, setShowValidationErrors] = useState(false);
    const { mode, studentAddress, certificate, replaces } = form;
    const isCorrection = mode === 'correct';
    const hasFile = certificate.kind === 'file';
    const isBusy = status !== 'idle';
    const validation = validateCertificateForm(form);
    const fieldErrors = showValidationErrors ? validation.errors : {};

    function changeForm(action) {
        dispatch(action);
        setError(null);
    }

    const handleUpload = async (target) => {
        setStatus(target);
        try {
            const selection = await DocumentPicker.getDocumentAsync({
                type: '*/*',
                copyToCacheDirectory: true,
            });
            if (selection.canceled) return;

            const { uri, name, size } = selection.assets[0];
            if (size > UI_CONFIG.MAX_FILE_SIZE) {
                Alert.alert('Error', 'File size must be less than 10MB');
                return;
            }

            const value = await new File(uri).base64();
            if (!value) {
                Alert.alert('Error', 'Could not read the selected file');
                return;
            }

            if (target === 'pickingPreviousFile') {
                changeForm({ type: 'replacementChanged', value: unsaltedDigest(value, 'file') });
                return;
            }

            changeForm({ type: 'certificateChanged', certificate: { kind: 'file', name, size, value } });
            Alert.alert('Success', `File "${name}" uploaded successfully`);
        } catch (error) {
            console.error('Error picking document:', error);
            Alert.alert('Error', 'Failed to upload file. Please try again.');
        } finally {
            setStatus('idle');
        }
    };

    function showDelivery(result) {
        const message = deliveryMessage(result, certificate);

        function finish() {
            setStatus('idle');
            if (navigation.isFocused()) router.back();
        }

        async function share() {
            try {
                await Share.share({ message });
                finish();
            } catch {
                Alert.alert(
                    'Could Not Share',
                    message,
                    [{ text: 'Try Again', onPress: share }, { text: 'Done', onPress: finish }],
                    { cancelable: true, onDismiss: finish }
                );
            }
        }

        const title = isCorrection ? 'Certificate Corrected' : 'Certificate Issued';
        Alert.alert(
            result.alreadyIssued ? 'Already Issued' : title,
            result.alreadyIssued
                ? `This certificate is already on the student identity. No new transaction was submitted.\n\n${message}`
                : message,
            [{ text: 'Share', onPress: share }, { text: 'Done', onPress: finish }],
            { cancelable: true, onDismiss: finish }
        );
    }

    const handleSubmit = async () => {
        setShowValidationErrors(true);
        if (!validation.isValid) {
            Alert.alert('Validation Error', Object.values(validation.errors).join('\n'));
            return;
        }

        setStatus('submitting');
        setError(null);
        let result;
        try {
            result = await issueCertificate({
                issuerWallet: { address: connectedAddress },
                receiverWalletAddress: studentAddress,
                certificateReference: certificate.value,
                kind: certificate.kind,
                replaces: isCorrection ? replaces.trim() : null,
            });
        } catch (error) {
            setError(error.message);
            setStatus('idle');
            return;
        }

        if (!navigation.isFocused()) {
            setStatus('idle');
            return;
        }

        setStatus('delivering');
        showDelivery(result);
    };

    return (
        <Background
            noScroll
            headerStyle={styles.backgroundHeader}
            header={
                <View style={styles.header}>
                    <Appbar.Header style={styles.appbarHeader} statusBarHeight={0}>
                        <Appbar.BackAction disabled={isBusy} onPress={() => router.back()} />
                        <Appbar.Content title="Certificate Issuance" titleStyle={styles.headerTitle} />
                    </Appbar.Header>

                    <View style={styles.headerImageContainer}>
                        <HeaderImage imageSource={Images.splashScreenImage} />
                    </View>
                </View>
            }
            body={
                <View style={styles.container}>
                    <Text variant="titleLarge" style={styles.title}>
                        Issue or Correct a Certificate
                    </Text>

                    <ScrollView
                        style={styles.scrollView}
                        contentContainerStyle={styles.scrollContent}
                        showsVerticalScrollIndicator={false}
                    >
                        <View style={styles.section}>
                            <SegmentedButtons
                                value={mode}
                                onValueChange={value => changeForm({ type: 'modeChanged', value })}
                                buttons={[
                                    { value: 'issue', label: 'Issue new', disabled: isBusy },
                                    { value: 'correct', label: 'Correct existing', disabled: isBusy },
                                ]}
                            />
                        </View>

                        <View style={styles.section}>
                            <Text variant="titleLarge" style={styles.sectionTitle}>
                                Student Information
                            </Text>

                            <FormField
                                label="Student Wallet Address"
                                value={studentAddress}
                                onChange={value => changeForm({ type: 'studentAddressChanged', value })}
                                icon="wallet"
                                error={fieldErrors.studentAddress}
                                disabled={isBusy}
                                required
                                autoCapitalize="none"
                                placeholder="0x..."
                                helperText="The student's blockchain wallet address"
                            />
                        </View>

                        <View style={styles.section}>
                            <Text variant="titleLarge" style={styles.sectionTitle}>
                                Certificate Information
                            </Text>

                            <FormField
                                label="Certificate URL"
                                value={hasFile ? '' : certificate.value}
                                onChange={value => changeForm({
                                    type: 'certificateChanged',
                                    certificate: { kind: 'link', value },
                                })}
                                icon="link"
                                error={fieldErrors.certificate}
                                autoCapitalize="none"
                                placeholder="https://..."
                                disabled={isBusy}
                                editable={!hasFile}
                                helperText="Direct link to the certificate file (optional if uploading file)"
                            />

                            <View style={styles.uploadSection}>
                                <Button
                                    mode="outlined"
                                    onPress={() => handleUpload('pickingFile')}
                                    disabled={isBusy}
                                    loading={status === 'pickingFile'}
                                    icon="upload"
                                    style={styles.uploadButton}
                                    labelStyle={styles.uploadButtonLabel}
                                >
                                    {hasFile ? 'Change File' : 'Upload Certificate'}
                                </Button>

                                {hasFile && (
                                    <View style={styles.fileInfo}>
                                        <Text variant="titleLarge" style={styles.fileName}>
                                            {certificate.name}
                                        </Text>
                                        <Text variant="bodyMedium" style={styles.fileSize}>
                                            {certificate.size ? `${(certificate.size / 1024 / 1024).toFixed(2)} MB` : 'Size unavailable'}
                                        </Text>
                                        <Text variant="bodyMedium" style={styles.fileHint}>
                                            The uploaded file will be used instead of a URL.
                                        </Text>
                                    </View>
                                )}
                            </View>

                            {isCorrection && (
                                <View>
                                    <FormField
                                        label="Previous Certificate"
                                        value={replaces}
                                        onChange={value => changeForm({ type: 'replacementChanged', value })}
                                        icon="file-replace"
                                        error={fieldErrors.replaces}
                                        disabled={isBusy}
                                        required
                                        autoCapitalize="none"
                                        placeholder="Certificate link or unsalted digest (0x...)"
                                        helperText="Enter the link or digest, or upload the original file"
                                    />
                                    <Button
                                        mode="outlined"
                                        onPress={() => handleUpload('pickingPreviousFile')}
                                        disabled={isBusy}
                                        loading={status === 'pickingPreviousFile'}
                                        icon="upload"
                                        style={styles.uploadButton}
                                        labelStyle={styles.uploadButtonLabel}
                                    >
                                        Upload Previous Certificate
                                    </Button>
                                </View>
                            )}

                            <Text variant="bodyMedium" style={styles.fileHint}>
                                Course, grade and other details stay in the certificate itself: only a
                                salted digest is recorded on-chain.
                            </Text>
                        </View>

                        {error && (
                            <View style={styles.errorContainer}>
                                <Text variant="bodyMedium" style={styles.errorText}>
                                    {error}
                                </Text>
                            </View>
                        )}

                        <Button
                            mode="contained"
                            onPress={handleSubmit}
                            loading={status === 'submitting'}
                            disabled={isBusy}
                            style={styles.submitButton}
                            labelStyle={styles.submitButtonLabel}
                            icon="send"
                        >
                            {isCorrection ? 'Correct Certificate' : 'Issue Certificate'}
                        </Button>
                    </ScrollView>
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
        backgroundColor: Colors.backgroundColor,
        width: '100%',
        alignSelf: 'stretch',
    },
    appbarHeader: {
        width: '100%',
        alignSelf: 'stretch',
        backgroundColor: Colors.backgroundColor,
    },
    headerTitle: {
        fontFamily: 'Poppins-SemiBold',
        color: Colors.primary,
    },
    headerImageContainer: {
        alignSelf: 'center',
        marginVertical: 8,
    },
    container: {
        flex: 1,
        paddingHorizontal: 20,
    },
    title: {
        fontFamily: 'Poppins-Bold',
        fontSize: 24,
        color: Colors.primary,
        textAlign: 'center',
        marginBottom: 20,
    },
    scrollView: {
        flex: 1,
    },
    scrollContent: {
        paddingBottom: 40,
    },
    section: {
        marginBottom: 24,
    },
    sectionTitle: {
        fontFamily: 'Poppins-SemiBold',
        fontSize: 18,
        color: Colors.darkGray,
        marginBottom: 12,
    },
    uploadSection: {
        marginBottom: 16,
    },
    uploadButton: {
        borderColor: Colors.primary,
        borderWidth: 1,
        marginBottom: 12,
    },
    uploadButtonLabel: {
        fontFamily: 'Poppins-Medium',
        color: Colors.primary,
    },
    fileInfo: {
        backgroundColor: Colors.lightGray,
        padding: 12,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: Colors.success,
    },
    fileName: {
        fontFamily: 'Poppins-Medium',
        fontSize: 14,
        color: Colors.success,
        marginBottom: 4,
    },
    fileSize: {
        fontFamily: 'Poppins-Regular',
        fontSize: 12,
        color: Colors.gray,
    },
    fileHint: {
        fontFamily: 'Poppins-Regular',
        fontSize: 12,
        color: Colors.darkGray,
        marginTop: 4,
    },
    errorContainer: {
        backgroundColor: Colors.error,
        padding: 12,
        borderRadius: 8,
        marginBottom: 20,
    },
    errorText: {
        fontFamily: 'Poppins-Medium',
        color: Colors.white,
        textAlign: 'center',
    },
    submitButton: {
        backgroundColor: Colors.primary,
        paddingVertical: 8,
        borderRadius: 8,
        marginTop: 20,
    },
    submitButtonLabel: {
        fontFamily: 'Poppins-SemiBold',
        fontSize: 16,
        color: Colors.white,
    },
});

export default EmissionScreen;
