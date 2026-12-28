import { render } from '@testing-library/react-native';
import { PaperProvider } from 'react-native-paper';
import Profile from '../app/(tabs)/profile';
import { useSession } from '../contexts/SessionContext';

jest.mock('../contexts/SessionContext', () => ({ useSession: jest.fn() }));

function renderProfile() {
    return render(
        <PaperProvider settings={{ icon: () => null }}>
            <Profile />
        </PaperProvider>
    );
}

test('shows when the local profile was created if the year is recorded', async () => {
    // Given
    useSession.mockReturnValue({ userInfo: { name: 'Student', year: 2026 } });

    // When
    const app = await renderProfile();

    // Then
    expect(app.getByText('Local Profile Since')).toBeOnTheScreen();
    expect(app.getByText('2026')).toBeOnTheScreen();
});

test('omits the profile year row for an older profile without a recorded year', async () => {
    // Given
    useSession.mockReturnValue({ userInfo: { name: 'Student' } });

    // When
    const app = await renderProfile();

    // Then
    expect(app.getByText('Student')).toBeOnTheScreen();
    expect(app.queryByText('Local Profile Since')).toBeNull();
});
