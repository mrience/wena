// eslint-disable-next-line @typescript-eslint/no-require-imports
const { createDefaultEsmPreset } = require("ts-jest");

module.exports = {
  ...createDefaultEsmPreset(),
  testTimeout: 8000,
  moduleNameMapper: {
    "^aws-sdk-client-mock-jest$": require.resolve("aws-sdk-client-mock-jest"),
  },
};
