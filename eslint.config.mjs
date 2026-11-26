import tseslint from 'typescript-eslint';

export default [
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/.next/**',
      '**/.aspire/**',
      '**/.venv/**',
      'data/dbt/target/**',
      '**/generated/**',
    ],
  },
  ...tseslint.configs.recommended,
  {
    files: ['apps/admin/**/*.{ts,tsx}', 'apps/storefront/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '@mec/*',
                '!@mec/contracts',
                '!@mec/contracts/*',
                '**/packages/*/src/**',
              ],
              message: 'Browser apps use the public contracts package.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['packages/domain/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '@mec/*',
                '@nestjs/*',
                'drizzle-orm',
                'drizzle-orm/*',
                'pg',
                'ioredis',
                'bullmq',
              ],
              message: 'Domain policies are independent of infrastructure.',
            },
          ],
        },
      ],
    },
  },
];
