import React from 'react';
import { Redirect, router } from 'expo-router';
import { ActivityIndicator, Button, Dialog, Portal, Text } from 'react-native-paper';
import { View, StyleSheet } from 'react-native';
import Colors from '@/constants/colors';
import { ROUTES } from '@/constants/app';
import { useSession } from '@/contexts/SessionContext';
import InitialScreen from './initial-screen';

function App() {
    const { isGuest, userInfo, isLoading, error, resetError, connectWallet } = useSession();

    if (isLoading) {
        return (
            <View style={styles.loadingContainer}>
                <ActivityIndicator size="large" color={Colors.primary} />
            </View>
        );
    }

    if (error) {
        return (
            <View style={styles.errorContainer}>
                <Portal>
                    <Dialog visible onDismiss={resetError}>
                        <Dialog.Title>Error</Dialog.Title>
                        <Dialog.Content>
                            <Text>{error}</Text>
                        </Dialog.Content>
                        <Dialog.Actions>
                            <Button onPress={resetError}>OK</Button>
                        </Dialog.Actions>
                    </Dialog>
                </Portal>
            </View>
        );
    }

    if (!isGuest) {
        return <Redirect href={userInfo ? ROUTES.PROFILE : ROUTES.PROFILE_SETUP} />;
    }

    return (
        <View style={styles.container}>
            <InitialScreen onConnect={connectWallet} onGuest={() => router.push(ROUTES.VALIDATION)} />
        </View>
    );
}

const styles = StyleSheet.create({
    container: {
        flex: 1,
        backgroundColor: Colors.background,
    },
    loadingContainer: {
        flex: 1,
        justifyContent: 'center',
        alignItems: 'center',
        backgroundColor: Colors.background,
    },
    errorContainer: {
        flex: 1,
        justifyContent: 'center',
        alignItems: 'center',
        backgroundColor: Colors.background,
    },
});

export default App;
