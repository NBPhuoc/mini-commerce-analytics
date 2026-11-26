import tseslint from 'typescript-eslint';

export default [
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/.next/**',
      '**/.aspire/**',
      '**/generated/**',
    ],
  },
  ...tseslint.configs.recommended,
];
