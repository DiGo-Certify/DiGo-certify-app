import { Alert, Linking, Share, StyleSheet } from 'react-native';
import { Button, Text, Portal, Modal } from 'react-native-paper';
import Colors from '@/constants/colors';
import ClickableText from '@/components/ClickableText';
import { certificateToken } from '@/services/ethereum/scripts/claims/certificateSet';

/**
 * Details of a certificate kept on this device: its link (or file name), its
 * on-chain status, and actions to share it with a verifier (the certificate
 * with its salt) or remove it from the device.
 */
function CertificateDetailsModal({ visible, onDismiss, certificate, onRemove }) {
    if (!certificate) return null;

    const isLink = certificate.kind !== 'file';
    const shareMessage = isLink
        ? certificateToken(certificate.reference, certificate.salt)
        : `Certificate "${certificate.name}" (send the file too). Salt: ${certificate.salt}`;

    const confirmRemove = () =>
        Alert.alert(
            'Remove Certificate',
            'Remove this certificate from this device? It stays valid on-chain; you can obtain it again from your institution.',
            [
                { text: 'Cancel', style: 'cancel' },
                { text: 'Remove', style: 'destructive', onPress: () => onRemove(certificate) },
            ]
        );

    return (
        <Portal>
            <Modal onDismiss={onDismiss} visible={visible} contentContainerStyle={styles.modalView}>
                <Text style={styles.modalTitle}>{certificate.title}</Text>
                <Text style={styles.modalSubtitleText}>
                    {certificate.issuer || 'Unknown institution'} · {certificate.status}
                </Text>
                {isLink ? (
                    <ClickableText
                        text={certificate.reference}
                        style={styles.uriText}
                        onPress={() => Linking.openURL(certificate.reference)}
                    />
                ) : null}
                <Button
                    mode="contained"
                    icon="share-variant"
                    onPress={() => Share.share({ message: shareMessage })}
                    style={styles.modalSubmitButton}
                    labelStyle={styles.modalButtonText}
                >
                    Share with a verifier
                </Button>
                <Button mode="text" icon="delete" onPress={confirmRemove} textColor={Colors.error || '#D32F2F'}>
                    Remove from this device
                </Button>
            </Modal>
        </Portal>
    );
}

const styles = StyleSheet.create({
    modalView: {
        backgroundColor: Colors.solitudeGrey,
        padding: 24,
        marginHorizontal: 24,
        borderRadius: 8,
    },
    modalTitle: {
        fontSize: 24,
        fontFamily: 'Poppins-Bold',
        color: Colors.black,
    },
    modalSubtitleText: {
        fontSize: 15,
        lineHeight: 22,
        fontFamily: 'Poppins-Regular',
        color: Colors.darkGray,
        marginTop: 4,
    },
    modalSubmitButton: {
        marginTop: 20,
        borderRadius: 8,
        backgroundColor: Colors.green,
        width: '100%',
    },
    modalButtonText: {
        fontSize: 14,
        lineHeight: 20,
        fontFamily: 'Poppins-Bold',
        color: Colors.black,
    },
    uriText: {
        fontSize: 16,
        fontFamily: 'Poppins-Bold',
        textAlign: 'center',
        marginTop: 20,
        color: Colors.url,
    },
});

export default CertificateDetailsModal;
