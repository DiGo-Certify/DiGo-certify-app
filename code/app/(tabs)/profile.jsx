import React, { useState } from 'react';
import { View, StyleSheet, Alert } from 'react-native';
import { Text, TouchableRipple, Avatar, Button, Divider } from 'react-native-paper';
import { router } from 'expo-router';

import Background from '@/components/Background';
import SettingsModal from '@/components/SettingsModal';
import Colors from '@/constants/colors';
import { useSession } from '@/contexts/SessionContext';

const getInitials = name =>
    name
        .trim()
        .split(/\s+/)
        .slice(0, 2)
        .map(part => part[0])
        .join('')
        .toUpperCase();

function formatAddress(address) {
    return `${address.slice(0, 6)}...${address.slice(-4)}`;
}

const Profile = () => {
    const [showSettings, setShowSettings] = useState(false);
    const { connectWallet, logout, connectedAddress, signingAddress, userInfo, userType } = useSession();
    const username = userInfo?.name || 'User';
    const profileYear = userInfo?.year?.toString();

    const handleLogout = () => {
        const message = signingAddress
            ? 'Logging out removes the imported signing wallet from this device.'
            : 'Are you sure you want to log out?';
        Alert.alert('Log Out', message, [
            { text: 'Cancel', style: 'cancel' },
            {
                text: 'Log Out',
                style: 'destructive',
                onPress: async () => {
                    try {
                        await logout();
                        router.replace('/');
                    } catch {
                        Alert.alert('Log Out Failed', 'Could not log out. Please try again.');
                    }
                },
            },
        ]);
    };

    return (
        <Background
            noScroll={false}
            header={
                <View style={styles.headerContainer}>
                    <Text style={styles.screenTitle}>My Profile</Text>
                    <TouchableRipple onPress={() => setShowSettings(true)} borderless style={styles.settingsButton}>
                        <Avatar.Icon size={44} icon="cog-outline" color={Colors.black} style={styles.settingsIcon} />
                    </TouchableRipple>
                </View>
            }
            body={
                <View style={styles.container}>
                    <View style={styles.profileHeader}>
                        <Avatar.Text
                            size={112}
                            label={getInitials(username)}
                            style={styles.profileAvatar}
                            labelStyle={styles.profileAvatarLabel}
                        />

                        <View style={styles.profileInfo}>
                            <View style={styles.badgeContainer}>
                                <Text style={styles.badgeText}>{userType}</Text>
                            </View>
                            <Text style={styles.username} numberOfLines={1} adjustsFontSizeToFit>
                                {username}
                            </Text>
                            <Text style={styles.profileScope} numberOfLines={1}>
                                {userInfo?.profileScope || 'Stored on this device'}
                            </Text>
                        </View>
                    </View>

                    <Divider style={styles.divider} />

                    <View style={styles.statsContainer}>
                        <DetailItem
                            label="Connected Wallet"
                            value={connectedAddress ? formatAddress(connectedAddress) : 'Not connected'}
                            icon="wallet-outline"
                        />
                        {!connectedAddress && <Button onPress={connectWallet}>Connect Wallet</Button>}
                        <DetailItem
                            label="Imported Signing Wallet"
                            value={signingAddress ? formatAddress(signingAddress) : 'Not imported'}
                            icon="key-outline"
                        />
                        {profileYear ? (
                            <DetailItem
                                label="Local Profile Since"
                                value={profileYear}
                                icon="calendar-account-outline"
                            />
                        ) : null}
                    </View>

                    <SettingsModal
                        isVisible={showSettings}
                        onDismiss={() => setShowSettings(false)}
                        onLogout={handleLogout}
                        connectedAddress={connectedAddress}
                    />
                </View>
            }
        />
    );
};

const DetailItem = ({ label, value, icon, valueColor }) => (
    <View style={styles.detailRow}>
        <View style={styles.detailIconBox}>
            <Avatar.Icon size={24} icon={icon} color={Colors.darkGray} style={{ backgroundColor: 'transparent' }} />
        </View>
        <View style={styles.detailContent}>
            <Text style={styles.detailLabel}>{label}</Text>
            <Text style={[styles.detailValue, valueColor && { color: valueColor }]}>{value}</Text>
        </View>
    </View>
);

const styles = StyleSheet.create({
    headerContainer: {
        flexDirection: 'row',
        justifyContent: 'space-between',
        alignItems: 'center',
        paddingBottom: 10,
    },
    screenTitle: {
        fontFamily: 'Poppins-Bold',
        fontSize: 28,
        color: Colors.black,
    },
    settingsButton: {
        borderRadius: 22,
        paddingHorizontal: 16,
    },
    settingsIcon: {
        backgroundColor: Colors.solitudeGrey,
    },
    container: {
        flex: 1,
        paddingHorizontal: 24,
        marginTop: -30,
    },
    profileHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        marginVertical: 30,
    },
    profileAvatar: {
        backgroundColor: Colors.primary,
        marginRight: 24,
    },
    profileAvatarLabel: {
        color: Colors.white,
        fontFamily: 'Poppins-SemiBold',
    },
    profileInfo: {
        flex: 1,
        justifyContent: 'center',
    },
    badgeContainer: {
        backgroundColor: Colors.primary,
        alignSelf: 'flex-start',
        paddingHorizontal: 10,
        paddingVertical: 4,
        borderRadius: 8,
        marginBottom: 8,
    },
    badgeText: {
        color: 'white',
        fontSize: 10,
        fontFamily: 'Poppins-Bold',
        textTransform: 'uppercase',
    },
    username: {
        fontFamily: 'Poppins-Bold',
        fontSize: 24,
        color: Colors.black,
        lineHeight: 30,
    },
    profileScope: {
        fontFamily: 'Poppins-Regular',
        fontSize: 13,
        color: Colors.darkGray,
        marginTop: 4,
    },
    divider: {
        backgroundColor: '#E0E0E0',
        height: 1,
        marginBottom: 24,
    },
    statsContainer: {
        gap: 16,
    },
    detailRow: {
        flexDirection: 'row',
        alignItems: 'center',
        paddingVertical: 12,
        borderBottomWidth: 1,
        borderBottomColor: '#F5F5F5',
    },
    detailIconBox: {
        width: 40,
        alignItems: 'center',
    },
    detailContent: {
        marginLeft: 12,
    },
    detailLabel: {
        fontFamily: 'Poppins-Regular',
        fontSize: 12,
        color: Colors.darkGray,
    },
    detailValue: {
        fontFamily: 'Poppins-SemiBold',
        fontSize: 16,
        color: Colors.black,
    },
});

export default Profile;
