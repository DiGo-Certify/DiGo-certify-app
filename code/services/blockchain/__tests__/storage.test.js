import { exportSaltKeys, getCurrentSaltKey, getSaltKeys, importSaltKeys, rotateSaltKey } from '../saltKeys';
import { listStoredCertificates, removeStoredCertificate, saveCertificate } from '../certificateStore';

jest.mock('expo-secure-store', () => {
    const store = new Map();
    return {
        getItemAsync: jest.fn(async key => store.get(key) ?? null),
        setItemAsync: jest.fn(async (key, value) => { store.set(key, value); }),
    };
});
jest.mock('@react-native-async-storage/async-storage', () =>
    require('@react-native-async-storage/async-storage/jest/async-storage-mock'));

const INSTITUTION = '0x00000000000000000000000000000000000000AA';
const STUDENT = '0x00000000000000000000000000000000000000BB';

describe('institution salt keys (secure storage)', () => {
    it('creates a key on first use, keeps it, and keeps old keys on rotation', async () => {
        const first = await getCurrentSaltKey(INSTITUTION);
        expect(first).toMatch(/^0x[0-9a-f]{64}$/);
        expect(await getCurrentSaltKey(INSTITUTION)).toBe(first);

        const second = await rotateSaltKey(INSTITUTION);
        expect(await getCurrentSaltKey(INSTITUTION)).toBe(second);
        expect(await getSaltKeys(INSTITUTION.toLowerCase())).toEqual([first, second]);
    });

    it('restores keys from a backup, only for the same institution', async () => {
        const backup = await exportSaltKeys(INSTITUTION);
        const other = '0x00000000000000000000000000000000000000CC';
        await expect(importSaltKeys(other, backup)).rejects.toThrow('different institution');

        const lost = '0x00000000000000000000000000000000000000DD';
        await importSaltKeys(lost, backup.replace(INSTITUTION, lost));
        expect(await getSaltKeys(lost)).toEqual(await getSaltKeys(INSTITUTION));
    });
});

describe("student's certificate store (device)", () => {
    it('saves, lists and removes certificates per wallet', async () => {
        await saveCertificate(STUDENT, { digest: '0x01', kind: 'link', reference: 'https://a', salt: '0xs1' });
        await saveCertificate(STUDENT, { digest: '0x02', kind: 'file', reference: 'base64', name: 'msc.pdf', salt: '0xs2' });
        await saveCertificate(STUDENT, { digest: '0x01', kind: 'link', reference: 'https://a', salt: '0xs1' });

        expect((await listStoredCertificates(STUDENT.toLowerCase())).map(c => c.id)).toEqual(['0x01', '0x02']);

        await removeStoredCertificate(STUDENT, '0x01');
        expect((await listStoredCertificates(STUDENT)).map(c => c.name)).toEqual(['msc.pdf']);
        expect(await listStoredCertificates('0x00000000000000000000000000000000000000EE')).toEqual([]);
    });
});
