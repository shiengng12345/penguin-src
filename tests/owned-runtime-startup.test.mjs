import { test } from 'node:test';
import { runtimeConcurrencyTests } from './helpers/owned-runtime-concurrency.mjs';

// Owned-fixture mode: real CLI and MCP launchers and the bundled MCP race on one private runtime generation.
test('owned runtime legitimate creator concurrency', runtimeConcurrencyTests);
