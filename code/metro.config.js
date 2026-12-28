const { getDefaultConfig } = require('expo/metro-config');

const config = getDefaultConfig(__dirname);

config.resolver.resolveRequest = (context, moduleName, platform) => {
    // These packages' legacy browser maps rewrite public exports to private file paths.
    if (moduleName === '@noble/hashes/crypto' || moduleName === 'multiformats/basics') {
        const mainFields = context.mainFields.filter(field => field !== 'browser');
        return context.resolveRequest({ ...context, mainFields }, moduleName, platform);
    }

    return context.resolveRequest(context, moduleName, platform);
};

module.exports = config;
