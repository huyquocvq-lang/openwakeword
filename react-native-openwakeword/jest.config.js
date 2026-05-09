/**
 * Jest config for react-native-openwakeword unit tests.
 *
 * Uses babel-jest with TypeScript preset so tests can import directly from
 * `src/` without a separate tsc pre-step. The `react-native` import is
 * substituted by `__tests__/__mocks__/react-native.ts`.
 */

module.exports = {
  testEnvironment: 'node',
  testMatch: ['<rootDir>/__tests__/**/*.test.ts'],
  moduleNameMapper: {
    '^react-native$': '<rootDir>/__tests__/__mocks__/react-native.ts',
  },
  transform: {
    '^.+\\.(ts|tsx)$': ['babel-jest', { configFile: './babel.config.js' }],
  },
  moduleFileExtensions: ['ts', 'tsx', 'js', 'jsx', 'json'],
  collectCoverageFrom: ['src/**/*.{ts,tsx}', '!src/**/*.d.ts'],
};
