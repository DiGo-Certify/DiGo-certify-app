import { StatusBar } from 'expo-status-bar';
import { Tabs } from 'expo-router';
import { BottomNavigation } from 'react-native-paper';

import Colors from '@/constants/colors';
import icons from '@/constants/icons';
import { useSession } from '@/contexts/SessionContext';

const tabIcons = {
    'home/index': icons.home,
    profile: icons.profile,
    admin: icons.admin,
    validation: icons.certificate,
};

function renderTabBar({ state, descriptors, emitter, navigateToTab, insets }) {
    const routes = state.routes.map(route => ({
        ...route,
        title: descriptors[route.key].options.title,
        focusedIcon: tabIcons[route.name],
    }));

    return (
        <BottomNavigation.Bar
            navigationState={{ index: state.index, routes }}
            onTabPress={({ route }) => {
                const event = emitter.emit({ type: 'tabPress', target: route.key, canPreventDefault: true });
                if (!event.defaultPrevented && route.key !== routes[state.index].key) {
                    navigateToTab(route.key);
                }
            }}
            onTabLongPress={({ route }) => emitter.emit({ type: 'tabLongPress', target: route.key })}
            getAccessibilityLabel={({ route }) => route.title}
            safeAreaInsets={insets}
            style={{ backgroundColor: Colors.grey }}
            activeIndicatorStyle={{ backgroundColor: Colors.white }}
        />
    );
}

export default function TabLayout() {
    const { isAdmin, isGuest } = useSession();

    return (
        <>
            <Tabs backBehavior="history" screenOptions={{ headerShown: false }} tabBar={renderTabBar}>
                <Tabs.Protected guard={!isAdmin && !isGuest}>
                    <Tabs.Screen name="home/index" options={{ title: 'Home' }} />
                </Tabs.Protected>
                <Tabs.Protected guard={!isGuest}>
                    <Tabs.Screen name="profile" options={{ title: 'Profile' }} />
                </Tabs.Protected>
                <Tabs.Protected guard={isAdmin}>
                    <Tabs.Screen name="admin" options={{ title: 'Admin' }} />
                </Tabs.Protected>
                <Tabs.Screen name="validation" options={{ title: 'Validation' }} />
            </Tabs>
            <StatusBar style="light" />
        </>
    );
}
