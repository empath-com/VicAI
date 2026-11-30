const path = require('node:path');

// Jest matches absolute paths and normalizes slash separators for each platform.
const legacyPath = path.resolve(__dirname, '../legacy').split(path.sep)
  .map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('/');
const legacyPattern = `^${legacyPath}(/|$)`;

module.exports = {
  testEnvironment: 'node',
  roots: ['<rootDir>/test', '<rootDir>/lambda/lib/__tests__'],
  testMatch: ['**/*.test.ts', '**/*.test.js'],
  testPathIgnorePatterns: ['/node_modules/', legacyPattern],
  modulePathIgnorePatterns: [legacyPattern],
  transform: {
    '^.+\\.tsx?$': 'ts-jest'
  }
};
