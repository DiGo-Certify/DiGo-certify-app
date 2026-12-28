import { createContext, useContext, useState } from 'react';
import { Text } from 'react-native';
import { Stack } from 'expo-router';
import { act, fireEvent, renderRouter, testRouter } from 'expo-router/testing-library';
import { PaperProvider } from 'react-native-paper';
import TabLayout from '../app/(tabs)/_layout';
import { USER_TYPES } from '../constants/app';
import { useSession } from '../contexts/SessionContext';

jest.mock('../contexts/SessionContext', () => ({ useSession: jest.fn() }));

const RoleContext = createContext();

async function renderTabs(type, initialUrl) {
    let setRole;
    useSession.mockImplementation(() => {
        const role = useContext(RoleContext);
        return { isAdmin: role === USER_TYPES.ADMIN, isGuest: role === USER_TYPES.GUEST };
    });

    function RootLayout() {
        const [role, updateRole] = useState(type);
        setRole = updateRole;
        return (
            <RoleContext.Provider value={role}>
                <PaperProvider>
                    <Stack screenOptions={{ headerShown: false }} />
                </PaperProvider>
            </RoleContext.Provider>
        );
    }

    const app = await renderRouter(
        {
            _layout: RootLayout,
            '(tabs)/_layout': TabLayout,
            '(tabs)/home/index': () => <Text>Student home</Text>,
            '(tabs)/profile': () => <Text>My profile</Text>,
            '(tabs)/admin': () => <Text>Issuer tools</Text>,
            '(tabs)/validation': () => <Text>Verify certificate</Text>,
            emission: () => <Text>Issue certificate</Text>,
        },
        { initialUrl },
    );
    await fireEvent(app.getByTestId('bottom-navigation-bar-outer-layer'), 'layout', {
        nativeEvent: { layout: { width: 390, height: 80 } },
    });
    return { ...app, changeRole: role => act(async () => setRole(role)) };
}

test('opens the requested tab and keeps the route in sync with tab taps', async () => {
    // Given
    const app = await renderTabs(USER_TYPES.DEFAULT, '/profile');
    expect(app.getByText('My profile')).toBeOnTheScreen();

    // When
    await fireEvent.press(app.getByLabelText('Home'));
    // Then
    expect(app.getPathname()).toBe('/home');
    expect(app.getByText('Student home')).toBeOnTheScreen();

    // When the user goes back
    await testRouter.back('/profile');
    // Then
    expect(app.getByText('My profile')).toBeOnTheScreen();
});

test('returns to Admin after opening an issuer action', async () => {
    // Given
    const app = await renderTabs(USER_TYPES.ADMIN, '/profile');
    expect(app.queryByLabelText('Home')).toBeNull();
    await fireEvent.press(app.getByLabelText('Admin'));
    expect(app.getPathname()).toBe('/admin');

    // When
    await testRouter.push('/emission');
    await testRouter.back('/admin');
    // Then
    expect(app.getByText('Issuer tools')).toBeOnTheScreen();
});

test('redirects guests to Validation when they open an unavailable tab', async () => {
    // Given
    const role = USER_TYPES.GUEST;

    // When
    const app = await renderTabs(role, '/profile');
    // Then
    expect(app.getPathname()).toBe('/validation');
    expect(app.queryByLabelText('Profile')).toBeNull();
    expect(app.getByText('Verify certificate')).toBeOnTheScreen();
});

test('keeps Validation selected when switching to the guest tab list', async () => {
    // Given
    const app = await renderTabs(USER_TYPES.ADMIN, '/validation');
    // When
    await app.changeRole(USER_TYPES.GUEST);

    // Then
    expect(app.getPathname()).toBe('/validation');
    expect(app.getByLabelText('Validation')).toBeSelected();
    expect(app.queryByLabelText('Profile')).toBeNull();
    expect(app.queryByLabelText('Admin')).toBeNull();
});
