import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/**/test/unit/**/*.test.ts', 'mock-drive/test/unit/**/*.test.*'],
    restoreMocks: true,
    environmentOptions: { jsdom: { url: 'http://127.0.0.1:1234/' } },
  },
});
