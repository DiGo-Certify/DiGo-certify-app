import React, { useReducer } from 'react';
import { View, Text, StyleSheet, Alert } from 'react-native';
import { IconButton } from 'react-native-paper';
import * as DocumentPicker from 'expo-document-picker';
import { File } from 'expo-file-system';

import Images from '@/constants/images';
import FormField from '@/components/FormField';
import ActionButton from '@/components/ActionButton';
import colors from '@/constants/colors';
import Background from '@/components/Background';
import HeaderImage from '@/components/HeaderImage';
import ValidatedModal from '@/components/ValidatedModal';

import { useSession } from '@/contexts/SessionContext';
import { validateValidationForm } from '@/utils/validation';
import { saveCertificate, validateCertificate } from '@/services/blockchain';

const initialState = {
    form: {
        userAddress: '',
        certificate: { kind: 'link', value: '' },
        salt: '',
    },
    result: null,
};

function reduce(state, action) {
    switch (action.type) {
        case 'formChanged':
            return { form: { ...state.form, ...action.fields }, result: null };
        case 'validationFinished':
            // An RPC response is only relevant while its submitted form is current.
            return state.form === action.form ? { ...state, result: action.result } : state;
        case 'resultDismissed':
            return state.result === action.result ? { ...state, result: null } : state;
        default:
            return state;
    }
}

const Validation = () => {
    const [{ form, result }, dispatch] = useReducer(reduce, initialState);
    const { certificateAddress } = useSession();
    const { userAddress, certificate, salt } = form;

    const changeForm = fields => dispatch({ type: 'formChanged', fields });
    const dismissResult = () => dispatch({ type: 'resultDismissed', result });

    // A student keeps their own certificates on the device (only salted digests
    // are on-chain): offer to save one once it has validated for their wallet.
    const canSave =
        result?.isValid && certificateAddress && userAddress.toLowerCase() === certificateAddress.toLowerCase();

    const handleValidate = async () => {
        const validation = validateValidationForm({
            userAddress,
            certificateProvided: Boolean(certificate.value),
            certificateLink: certificate.kind === 'link' ? certificate.value : '',
        });
        if (!validation.isValid) {
            Alert.alert('Error', Object.values(validation.errors).join('\n'));
            return;
        }

        try {
            const validationResult = await validateCertificate(
                userAddress,
                certificate.value,
                salt.trim() || null,
                certificate.kind
            );
            dispatch({ type: 'validationFinished', form, result: validationResult });
        } catch (error) {
            console.error(error);
            Alert.alert('Error', error.message || 'Validation failed');
        }
    };

    const handleSave = async () => {
        try {
            const { reference, salt: certificateSalt, digest, kind } = result.certificate;
            const { issuer } = result;
            await saveCertificate(certificateAddress, {
                kind,
                reference,
                name: kind === 'file' ? certificate.name : reference,
                salt: certificateSalt,
                digest,
                issuer: issuer?.institutionID ? `Institution #${issuer.institutionID}` : issuer?.address,
            });
            dismissResult();
            Alert.alert('Saved', 'The certificate was added to My Certificates on this device.');
        } catch (error) {
            Alert.alert('Error', error.message || 'Could not save the certificate');
        }
    };

    const handleDocumentPicker = async () => {
        try {
            const selection = await DocumentPicker.getDocumentAsync({
                type: '*/*',
                copyToCacheDirectory: true,
            });

            if (selection.canceled) return;

            const { uri, name } = selection.assets[0];
            const fileContents = await new File(uri).base64();
            changeForm({ certificate: { kind: 'file', name, value: fileContents } });
        } catch (error) {
            console.error('Could not read the selected file:', error);
            Alert.alert('Error', 'Could not read the selected file.');
        }
    };

    return (
        <>
            <Background
                header={
                    <View style={styles.header}>
                        <HeaderImage imageSource={Images.splashScreenImage} />
                    </View>
                }
                body={
                    <View>
                        <Text style={styles.title}>Certificate Validation</Text>

                        <View style={styles.formContainer}>
                            <FormField
                                label="Insert Student Address"
                                icon="account"
                                value={userAddress}
                                onChange={address => changeForm({ userAddress: address })}
                                outSideIconComponent={
                                    <IconButton
                                        icon={certificateAddress ? 'account-plus' : 'account-off'}
                                        iconColor="black"
                                        size={24}
                                        accessibilityLabel="Use my wallet address"
                                        onPress={() => changeForm({ userAddress: certificateAddress })}
                                        disabled={!certificateAddress}
                                    />
                                }
                            />

                            <FormField
                                label="Insert Certificate Link"
                                icon="certificate"
                                value={certificate.kind === 'file' ? certificate.name : certificate.value}
                                onChange={value => changeForm({ certificate: { kind: 'link', value } })}
                                outSideIconComponent={
                                    <IconButton
                                        icon="file-upload"
                                        iconColor="black"
                                        size={24}
                                        accessibilityLabel="Upload a certificate file"
                                        onPress={handleDocumentPicker}
                                    />
                                }
                            />
                            <FormField
                                label="Certificate Salt"
                                icon="key"
                                value={salt}
                                onChange={value => changeForm({ salt: value })}
                                placeholder="0x... (not needed if the link carries it)"
                            />
                        </View>
                    </View>
                }
                footer={
                    <ActionButton
                        text="Validate"
                        buttonStyle={styles.validateButton}
                        textStyle={styles.validateButtonText}
                        mode={'elevated'}
                        onPress={handleValidate}
                        color={colors.backgroundColor}
                    />
                }
            />

            {result && (
                <ValidatedModal result={result} onDismiss={dismissResult} onSave={canSave ? handleSave : null} />
            )}
        </>
    );
};

export default Validation;

const styles = StyleSheet.create({
    header: {
        flex: 1,
        justifyContent: 'center',
        alignItems: 'center',
    },
    title: {
        fontSize: 30,
        fontFamily: 'Poppins-ExtraBold',
        textAlign: 'center',
        marginBottom: 10,
    },
    formContainer: {
        marginTop: 16,
    },
    validateButton: {
        borderRadius: 16,
        borderWidth: 4,
        borderColor: colors.white,
        elevation: 5,
    },
    validateButtonText: {
        fontSize: 30,
        lineHeight: 40,
        width: '70%',
        fontFamily: 'Poppins-ExtraBold',
        color: colors.black,
    },
});
