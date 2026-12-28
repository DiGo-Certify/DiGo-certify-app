import { Slot } from 'expo-router';
import { act, fireEvent, renderRouter } from 'expo-router/testing-library';
import * as DocumentPicker from 'expo-document-picker';
import { File } from 'expo-file-system';
import { PaperProvider } from 'react-native-paper';
import Validation from '../app/(tabs)/validation';
import { saveCertificate, validateCertificate } from '../services/blockchain';
import { useSession } from '../contexts/SessionContext';

jest.mock('expo-document-picker', () => ({ getDocumentAsync: jest.fn() }));
jest.mock('expo-file-system', () => ({ File: jest.fn() }));
jest.mock('../contexts/SessionContext', () => ({ useSession: jest.fn() }));
jest.mock('../services/blockchain', () => ({
    saveCertificate: jest.fn(),
    validateCertificate: jest.fn(),
}));

const wallet = '0x0000000000000000000000000000000000000001';
const link = 'https://university.example/certificates/123';
const salt = '0x' + 'a'.repeat(64);
const file = { uri: 'file:///certificate.pdf', name: 'certificate.pdf', value: 'JVBERi0xLjc=' };

function RootLayout() {
    return (
        <PaperProvider settings={{ icon: () => null }}>
            <Slot />
        </PaperProvider>
    );
}

function renderValidation() {
    return renderRouter({ _layout: RootLayout, index: Validation });
}

function pickCertificate() {
    DocumentPicker.getDocumentAsync.mockResolvedValue({
        canceled: false,
        assets: [{ uri: file.uri, name: file.name }],
    });
    File.mockImplementation(() => ({ base64: async () => file.value }));
}

function verifiedCertificate(kind, reference) {
    return {
        isValid: true,
        checks: { digestMatch: true, onChainVerified: true },
        issuer: { institutionID: 'university' },
        certificate: { kind, reference, salt, digest: '0x' + 'b'.repeat(64) },
    };
}

beforeEach(() => {
    jest.resetAllMocks();
    useSession.mockReturnValue({ certificateAddress: null });
});

test('validates a salted link as a guest and hides saving', async () => {
    // Given
    validateCertificate.mockResolvedValue(verifiedCertificate('link', link));
    const app = await renderValidation();
    const token = `${link}#certify-salt=${salt}`;

    await fireEvent.changeText(app.getByLabelText('Insert Student Address'), wallet);
    await fireEvent.changeText(app.getByLabelText('Insert Certificate Link'), token);
    // When
    await fireEvent.press(app.getByText('Validate'));

    // Then
    expect(validateCertificate).toHaveBeenCalledWith(wallet, token, null, 'link');
    expect(app.getByText('Certificate validated with success!')).toBeOnTheScreen();
    expect(app.queryByText('Save to My Certificates')).toBeNull();
});

test('validates a picked file for the local wallet and saves its name and bytes', async () => {
    // Given
    useSession.mockReturnValue({ certificateAddress: wallet });
    pickCertificate();
    const result = verifiedCertificate('file', file.value);
    validateCertificate.mockResolvedValue(result);
    const app = await renderValidation();

    await fireEvent.press(app.getByLabelText('Use my wallet address'));
    await fireEvent.press(app.getByLabelText('Upload a certificate file'));
    expect(app.getByDisplayValue(file.name)).toBeOnTheScreen();
    await fireEvent.changeText(app.getByLabelText('Certificate Salt'), ` ${salt} `);
    // When
    await fireEvent.press(app.getByText('Validate'));

    // Then
    expect(validateCertificate).toHaveBeenCalledWith(wallet, file.value, salt, 'file');

    // When the student saves the validated file
    await fireEvent.press(app.getByText('Save to My Certificates'));
    // Then
    expect(saveCertificate).toHaveBeenCalledWith(wallet, {
        ...result.certificate,
        name: file.name,
        issuer: 'Institution #university',
    });
    expect(app.queryByText('Save to My Certificates')).toBeNull();
});

test('editing the certificate field switches it from a file to a link', async () => {
    // Given
    pickCertificate();
    validateCertificate.mockResolvedValue({ isValid: false, reason: 'No matching certificate' });
    const app = await renderValidation();

    await fireEvent.press(app.getByLabelText('Upload a certificate file'));
    // When
    await fireEvent.changeText(app.getByLabelText('Insert Certificate Link'), link);
    await fireEvent.changeText(app.getByLabelText('Insert Student Address'), wallet);
    await fireEvent.press(app.getByText('Validate'));

    // Then
    expect(validateCertificate).toHaveBeenCalledWith(wallet, link, null, 'link');
    expect(app.getByText('No matching certificate')).toBeOnTheScreen();
    expect(app.queryByText('Save to My Certificates')).toBeNull();
});

test('discards a validation response when the submitted form has changed', async () => {
    // Given
    let finishValidation;
    const pendingValidation = new Promise(resolve => {
        finishValidation = resolve;
    });
    validateCertificate.mockReturnValue(pendingValidation);
    const app = await renderValidation();

    await fireEvent.changeText(app.getByLabelText('Insert Student Address'), wallet);
    await fireEvent.changeText(app.getByLabelText('Insert Certificate Link'), link);
    // When
    const press = fireEvent.press(app.getByText('Validate'));
    await fireEvent.changeText(app.getByLabelText('Insert Certificate Link'), `${link}/replacement`);
    await act(async () => {
        finishValidation(verifiedCertificate('link', link));
        await press;
    });

    // Then
    expect(app.queryByText('Certificate validated with success!')).toBeNull();
});
