/**
 * Autolinking config for react-native-openwakeword.
 *
 * Tells the React Native CLI where the platform-specific module sources live
 * inside this package. Both `android/` and `ios/` are added in later phases.
 */

module.exports = {
  dependency: {
    platforms: {
      android: {
        sourceDir: './android',
        packageImportPath: 'import com.openwakeword.OpenWakeWordPackage;',
        packageInstance: 'new OpenWakeWordPackage()',
      },
      ios: {
        podspecPath: __dirname + '/react-native-openwakeword.podspec',
      },
    },
  },
};
