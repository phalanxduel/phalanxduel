import { defineConfig } from 'vitest/config';
import { preferTsSourceImports } from '../scripts/build/resolve-source.ts';

export default defineConfig({
  plugins: [preferTsSourceImports()],
  test: {
    environment: 'node',
  },
});
