import { Alert, Share } from 'react-native';
import { Stack } from 'expo-router';
import { act, fireEvent, renderRouter, testRouter } from 'expo-router/testing-library';
import * as DocumentPicker from 'expo-document-picker';
import { File } from 'expo-file-system';
import { PaperProvider } from 'react-native-paper';
import Emission from '../app/emission';
import RevokeCertificate from '../app/revoke';
import { useSession } from '../contexts/SessionContext';
import { issueCertificate, revokeCertificate } from '../services/blockchain';

jest.mock('expo-document-picker', () => ({ getDocumentAsync: jest.fn() }));
jest.mock('expo-file-system', () => ({ File: jest.fn() }));
jest.mock('../contexts/SessionContext', () => ({ useSession: jest.fn() }));
jest.mock('../services/blockchain', () => ({
    issueCertificate: jest.fn(),
    revokeCertificate: jest.fn(),
}));

const connectedAddress = '0x0000000000000000000000000000000000000001';
const signingAddress = '0x0000000000000000000000000000000000000002';
const link = 'https://university.example/certificate';
const salt = '0x' + 'a'.repeat(64);
const token = `${link}#digo-salt=${salt}`;

beforeEach(() => {
    jest.clearAllMocks();
    useSession.mockReturnValue({ connectedAddress, signingAddress });
    jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    jest.spyOn(Share, 'share').mockResolvedValue({ action: Share.sharedAction });
});

afterEach(() => jest.restoreAllMocks());

async function openScreen(path, screen) {
    const app = await renderRouter({
        _layout: () => (
            <PaperProvider settings={{ icon: () => null }}>
                <Stack screenOptions={{ headerShown: false }} />
            </PaperProvider>
        ),
        index: () => null,
        [path]: screen,
    });

    await testRouter.push(`/${path}`);
    return app;
}

async function fillLink(app) {
    await fireEvent.changeText(app.getByLabelText(/^Student Wallet Address/), signingAddress);
    await fireEvent.changeText(app.getByLabelText('Certificate URL'), link);
}

function submit(app) {
    return fireEvent.press(app.getByRole('button', { name: 'Submit Certificate' }));
}

async function chooseAlertAction(text) {
    const [, , buttons] = Alert.alert.mock.lastCall;
    await act(async () => buttons.find(button => button.text === text).onPress());
}

test('requires a valid wallet and certificate before calling issuance', async () => {
    const app = await openScreen('emission', Emission);

    await submit(app);
    expect(Alert.alert).toHaveBeenCalledWith(
        'Validation Error',
        expect.stringContaining('Please provide either a certificate URL or upload a file')
    );

    await fireEvent.changeText(app.getByLabelText(/^Student Wallet Address/), '0x1234');
    await fireEvent.changeText(app.getByLabelText('Certificate URL'), 'invalid link');
    await submit(app);
    expect(Alert.alert).toHaveBeenLastCalledWith(
        'Validation Error',
        'Please enter a valid wallet address (0x...)\nPlease enter a valid URL'
    );
    expect(issueCertificate).not.toHaveBeenCalled();
});

test('corrects and shares a link using the connected institution', async () => {
    issueCertificate.mockResolvedValue({ token });
    const app = await openScreen('emission', Emission);
    const previousLink = `${link}/old#digo-salt=${salt}`;

    await fillLink(app);
    await fireEvent.changeText(app.getByLabelText('Corrects Certificate (optional)'), ` ${previousLink} `);
    await submit(app);

    expect(issueCertificate).toHaveBeenCalledWith({
        issuerWallet: { address: connectedAddress },
        receiverWalletAddress: signingAddress,
        certificateReference: link,
        kind: 'link',
        replaces: previousLink,
    });
    expect(Alert.alert).toHaveBeenCalledWith(
        'Certificate Issued', expect.stringContaining(token), expect.any(Array), expect.any(Object)
    );
    expect(Share.share).not.toHaveBeenCalled();
    await chooseAlertAction('Share');
    expect(Share.share).toHaveBeenCalledWith({ message: expect.stringContaining(token) });
    expect(app.getPathname()).toBe('/');
});

test('offers a file salt for a certificate that was already issued', async () => {
    DocumentPicker.getDocumentAsync.mockResolvedValue({
        canceled: false,
        assets: [{ uri: 'file:///certificate.pdf', name: 'certificate.pdf', size: 12 }],
    });
    File.mockImplementation(() => ({ base64: async () => 'JVBERi0xLjc=' }));
    issueCertificate.mockResolvedValue({ token: null, salt, alreadyIssued: true });
    const app = await openScreen('emission', Emission);

    await fillLink(app);
    await fireEvent.press(app.getByRole('button', { name: 'Upload Certificate' }));
    await submit(app);

    expect(issueCertificate).toHaveBeenCalledWith(expect.objectContaining({
        certificateReference: 'JVBERi0xLjc=',
        kind: 'file',
    }));
    expect(Alert.alert).toHaveBeenLastCalledWith(
        'Already Issued',
        expect.stringContaining(`"certificate.pdf":\n${salt}`),
        expect.any(Array),
        expect.any(Object)
    );
    await chooseAlertAction('Done');
    expect(app.getPathname()).toBe('/');
});

test('can retry sharing without issuing again', async () => {
    issueCertificate.mockResolvedValue({ token });
    Share.share.mockRejectedValueOnce(new Error('Share unavailable'));
    const app = await openScreen('emission', Emission);
    await fillLink(app);
    await submit(app);

    await chooseAlertAction('Share');
    expect(Alert.alert).toHaveBeenLastCalledWith(
        'Could Not Share', expect.stringContaining(token), expect.any(Array), expect.any(Object)
    );
    expect(app.getPathname()).toBe('/emission');

    await chooseAlertAction('Try Again');
    expect(issueCertificate).toHaveBeenCalledTimes(1);
    expect(Share.share).toHaveBeenCalledTimes(2);
    expect(app.getPathname()).toBe('/');
});

test('shows an issuance error and keeps the form available for retry', async () => {
    issueCertificate.mockRejectedValue(new Error('RPC unavailable'));
    const app = await openScreen('emission', Emission);
    await fillLink(app);
    await submit(app);

    expect(app.getByText('RPC unavailable')).toBeOnTheScreen();
    expect(app.getByDisplayValue(link)).toBeOnTheScreen();
    expect(app.getByRole('button', { name: 'Submit Certificate' })).toBeEnabled();
    expect(Share.share).not.toHaveBeenCalled();
});

test('revokes for the connected institution when a different signing wallet is imported', async () => {
    revokeCertificate.mockResolvedValue({ revoked: 1 });
    const app = await openScreen('revoke', RevokeCertificate);
    await fireEvent.changeText(app.getByLabelText('Student Wallet Address (optional)'), ` ${signingAddress} `);
    await fireEvent.changeText(app.getByLabelText('Certificate'), token);
    await fireEvent.press(app.getByRole('button', { name: 'Revoke Certificate' }));

    expect(revokeCertificate).toHaveBeenCalledWith({
        issuerWallet: { address: connectedAddress },
        receiverWalletAddress: signingAddress,
        certificate: token,
        salt: null,
        kind: 'link',
    });
});

function pickFile() {
    DocumentPicker.getDocumentAsync.mockResolvedValue({
        canceled: false,
        assets: [{ uri: 'file:///certificate.pdf', name: 'certificate.pdf' }],
    });
    File.mockImplementation(() => ({ base64: async () => 'JVBERi0xLjc=' }));
}

test('revokes a picked file using its bytes and the supplied salt', async () => {
    revokeCertificate.mockResolvedValue({ revoked: 1 });
    pickFile();
    const app = await openScreen('revoke', RevokeCertificate);

    await fireEvent.press(app.getByLabelText('Upload a certificate file'));
    expect(app.getByDisplayValue('certificate.pdf')).toBeOnTheScreen();
    await fireEvent.changeText(app.getByLabelText('Salt (optional)'), ` ${salt} `);
    await fireEvent.press(app.getByRole('button', { name: 'Revoke Certificate' }));

    expect(revokeCertificate).toHaveBeenCalledWith({
        issuerWallet: { address: connectedAddress },
        receiverWalletAddress: null,
        certificate: 'JVBERi0xLjc=',
        salt,
        kind: 'file',
    });
});

test('replaces a picked file with an unsalted digest and searches across students', async () => {
    revokeCertificate.mockResolvedValue({ revoked: 2 });
    pickFile();
    const app = await openScreen('revoke', RevokeCertificate);
    const digest = '0x' + 'b'.repeat(64);

    await fireEvent.press(app.getByLabelText('Upload a certificate file'));
    await fireEvent.changeText(app.getByLabelText('Salt (optional)'), salt);
    await fireEvent.changeText(app.getByLabelText('Certificate'), ` ${digest} `);
    expect(app.getByLabelText('Salt (optional)')).toBeDisabled();
    await fireEvent.press(app.getByRole('button', { name: 'Revoke Certificate' }));

    expect(revokeCertificate).toHaveBeenCalledWith({
        issuerWallet: { address: connectedAddress },
        receiverWalletAddress: null,
        certificate: digest,
        salt: null,
        kind: 'link',
    });
    expect(Alert.alert).toHaveBeenCalledWith(
        'Certificate Revoked',
        'The certificate was revoked on 2 identities.'
    );
});

test('rejects malformed revocation input before calling the service', async () => {
    const app = await openScreen('revoke', RevokeCertificate);
    const button = () => app.getByRole('button', { name: 'Revoke Certificate' });
    const addressField = app.getByLabelText('Student Wallet Address (optional)');
    const certificateField = app.getByLabelText('Certificate');

    await fireEvent.changeText(addressField, '0x1234');
    await fireEvent.press(button());
    expect(Alert.alert).toHaveBeenLastCalledWith('Validation Error', 'Please enter a valid wallet address (0x...)');

    await fireEvent.changeText(addressField, '');
    await fireEvent.changeText(certificateField, '0x1234');
    await fireEvent.press(button());
    expect(Alert.alert).toHaveBeenLastCalledWith('Validation Error', expect.stringContaining('SHA-256 digest'));

    await fireEvent.changeText(certificateField, link);
    await fireEvent.changeText(app.getByLabelText('Salt (optional)'), 'invalid salt');
    await fireEvent.press(button());
    expect(Alert.alert).toHaveBeenLastCalledWith('Validation Error', 'Enter a 0x-prefixed 32-byte salt.');
    expect(revokeCertificate).not.toHaveBeenCalled();
});
