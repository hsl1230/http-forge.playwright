const esbuild = require('esbuild');

const isProduction = process.env.NODE_ENV === 'production';

const commonConfig = {
    bundle: true,
    sourcemap: !isProduction,
    minify: isProduction,
    target: 'es2022',
    platform: 'node',
    external: ['@playwright/test', '@http-forge/core'],
};

const entries = [
    ['src/index.ts', 'index'],
    ['src/forge-env.ts', 'forge-env'],
    ['src/shared-types.ts', 'shared-types'],
    ['src/env.ts', 'env'],
    ['src/test.ts', 'test'],
];

async function build() {
    await Promise.all(
        entries.flatMap(([entry, name]) => [
            esbuild.build({
                ...commonConfig,
                entryPoints: [entry],
                outfile: `dist/${name}.js`,
                format: 'cjs',
            }),
            esbuild.build({
                ...commonConfig,
                entryPoints: [entry],
                outfile: `dist/${name}.mjs`,
                format: 'esm',
            }),
        ]),
    );

    console.log('✓ Build complete');
}

build().catch((err) => {
    console.error(err);
    process.exit(1);
});
