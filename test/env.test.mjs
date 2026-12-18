import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, describe, test } from 'node:test';

const require = createRequire(import.meta.url);
const { createForgeRuntime, loadForgeEnvironment } = require('../dist/env.js');

function writeFile(filePath, contents) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, contents, 'utf8');
}

function writeJson(filePath, value) {
    writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function createWorkspace() {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-playwright-env-'));
    const configDir = path.join(workspace, '.http-forge');
    const environmentsDir = path.join(configDir, 'assets', 'environments');
    const modulesDir = path.join(configDir, 'modules');

    writeJson(path.join(configDir, 'http-forge.config.json'), {
        version: '1.0',
        storage: {
            format: 'folder',
            root: './.http-forge/assets',
        },
        scripts: {
            modulePaths: ['./modules'],
            scope: 'shared',
            timeout: 5000,
        },
        request: {
            timeout: 12345,
            followRedirects: false,
            maxRedirects: 5,
            strictSSL: false,
            certificates: [
                {
                    host: '*.example.test',
                    certPath: '{{secret:fake/cert}}',
                    keyPath: '{{secret:fake/key}}',
                    enabled: true,
                },
            ],
        },
        environments: {
            default: 'dev',
        },
        secrets: {
            providers: {
                fake: {
                    provider: 'custom',
                    module: './fake-secret.cjs',
                },
            },
        },
    });

    writeJson(path.join(environmentsDir, '_global.json'), {
        variables: {
            globalGreeting: 'hello',
            globalToken: '{{secret:fake/api-key}}',
        },
        defaultHeaders: {
            'X-Global': '{{globalGreeting}}',
            Authorization: 'Bearer {{globalToken}}',
        },
    });

    writeJson(path.join(environmentsDir, 'dev.json'), {
        variables: {
            baseUrl: 'https://api.example.test',
            apiKey: '{{globalToken}}',
            greeting: '{{globalGreeting}}-dev',
            userId: '42',
            guid: '{{$guid}}',
        },
    });

    writeJson(path.join(environmentsDir, 'broken.json'), {
        variables: {
            missingSecret: '{{secret:fake/does-not-exist}}',
        },
    });

    writeJson(path.join(environmentsDir, 'secret-storage.json'), {
        secretVariables: ['dbPassword'],
        variables: {
            ok: 'yes',
        },
    });

    writeJson(path.join(modulesDir, 'package.json'), {
        name: 'forge-playwright-test-modules',
        private: true,
    });

    writeFile(path.join(modulesDir, 'fake-secret.cjs'), `
module.exports = function createFakeSecretResolver({ alias }) {
    const values = {
        'api-key': 'super-secret',
        'nested/token': 'nested-secret',
        cert: '-----BEGIN CERTIFICATE-----\\nMIIB\\n-----END CERTIFICATE-----',
        key: '-----BEGIN PRIVATE KEY-----\\nMIIB\\n-----END PRIVATE KEY-----',
    };
    return {
        providerName: 'fake:' + alias,
        async resolve(secretPath) {
            return values[secretPath];
        },
    };
};
`);

    return workspace;
}

describe('@http-forge/playwright/env', () => {
    let workspace;
    let runtime;

    before(() => {
        workspace = createWorkspace();
        runtime = createForgeRuntime({ workspaceFolder: workspace });
    });

    after(() => {
        runtime?.dispose();
        if (workspace) {
            fs.rmSync(workspace, { recursive: true, force: true });
        }
    });

    test('loads globals, environment variables, nested references, and secrets', async () => {
        const env = await runtime.forEnvironment('dev');

        assert.equal(env.name, 'dev');
        assert.equal(env.getActiveEnvironment(), 'dev');
        assert.deepEqual(
            [...env.getEnvironments()].sort(),
            ['broken', 'dev', 'secret-storage'],
        );

        assert.equal(env.get('baseUrl'), 'https://api.example.test');
        assert.equal(env.get('globalGreeting'), 'hello');
        assert.equal(env.get('greeting'), '{{globalGreeting}}-dev');

        assert.equal(env.resolve('{{greeting}}'), 'hello-dev');
        assert.equal(env.resolve('{{apiKey}}'), 'super-secret');
        assert.equal(env.resolve('{{globalToken}}'), 'super-secret');

        assert.equal(env.headers['X-Global'], 'hello');
        assert.equal(env.headers.Authorization, 'Bearer super-secret');

        assert.deepEqual(env.requestSettings, {
            timeout: 12345,
            ignoreHTTPSErrors: true,
            maxRedirects: 0,
        });
        assert.equal(env.clientCertificates.length, 1);
        assert.equal(env.clientCertificates[0].origin, 'https://api.example.test');
        assert.match(env.clientCertificates[0].cert.toString(), /BEGIN CERTIFICATE/);
        assert.match(env.clientCertificates[0].key.toString(), /BEGIN PRIVATE KEY/);
    });

    test('resolves dynamic variables on each call', async () => {
        const env = await runtime.forEnvironment('dev');

        const first = env.resolve('{{guid}}');
        const second = env.resolve('{{guid}}');

        assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
        assert.notEqual(first, second);
    });

    test('resolves nested objects and builds URLs with path and query params', async () => {
        const env = await runtime.forEnvironment('dev');

        assert.deepEqual(
            env.resolveObject({
                url: '{{baseUrl}}/users/{{userId}}',
                headers: { authorization: 'Bearer {{apiKey}}' },
            }),
            {
                url: 'https://api.example.test/users/42',
                headers: { authorization: 'Bearer super-secret' },
            },
        );

        assert.equal(
            env.buildUrl('{{baseUrl}}/users/:id', {
                params: { id: '{{userId}}' },
                query: { q: '{{greeting}}', page: '1' },
            }),
            'https://api.example.test/users/42?q=hello-dev&page=1',
        );

        assert.equal(
            env.resolvePath('{{baseUrl}}/users/:id', { id: '7' }),
            'https://api.example.test/users/7',
        );

        assert.equal(
            env.buildUrl('{{baseUrl}}/users/:id/favorites/:folderId?', {
                params: { id: '42', folderId: '' },
            }),
            'https://api.example.test/users/42/favorites/',
        );
    });

    test('resolves ad-hoc secret tokens with resolveSecrets', async () => {
        const env = await runtime.forEnvironment('dev');

        assert.deepEqual(
            await env.resolveSecrets({
                auth: '{{secret:fake/nested/token}}',
                url: '{{baseUrl}}/x',
            }),
            {
                auth: 'nested-secret',
                url: 'https://api.example.test/x',
            },
        );
    });

    test('exposes pm.environment, pm.variables, and pm.globals', async () => {
        const env = await runtime.forEnvironment('dev');

        assert.equal(env.pm.environment.get('baseUrl'), 'https://api.example.test');
        assert.equal(env.pm.variables.replaceIn('{{baseUrl}}/{{userId}}'), 'https://api.example.test/42');
        assert.equal(env.pm.globals.get('globalGreeting'), 'hello');

        env.pm.environment.set('localVar', '{{globalGreeting}}');
        assert.equal(env.resolve('{{localVar}}'), 'hello');
        assert.equal(env.pm.variables.toObject().localVar, '{{globalGreeting}}');

        env.pm.globals.set('runtimeGlobal', '{{baseUrl}}/v2');
        assert.equal(env.resolve('{{runtimeGlobal}}'), 'https://api.example.test/v2');
        assert.equal(env.pm.globals.get('runtimeGlobal'), '{{baseUrl}}/v2');

        env.pm.environment.unset('localVar');
        assert.equal(env.get('localVar'), undefined);
    });

    test('resolves an environment case-insensitively and rejects unknown names', async () => {
        const env = await runtime.forEnvironment('DEV');
        assert.equal(env.name, 'dev');

        await assert.rejects(
            () => runtime.forEnvironment('missing'),
            /Environment "missing" was not found/,
        );
    });

    test('fails on unresolved secrets and VS Code secretVariables by default', async () => {
        await assert.rejects(
            () => runtime.forEnvironment('broken'),
            /Unresolved secret token\(s\) in environment "broken"/,
        );

        await assert.rejects(
            () => runtime.forEnvironment('secret-storage'),
            /declares secretVariables \(dbPassword\).*VS Code SecretStorage/,
        );
    });

    test('can continue without secrets when explicitly allowed', async () => {
        const lenient = createForgeRuntime({
            workspaceFolder: workspace,
            allowUnresolvedSecrets: true,
            logger: () => {},
        });

        try {
            const broken = await lenient.forEnvironment('broken');
            assert.equal(broken.get('missingSecret'), '{{secret:fake/does-not-exist}}');
            assert.match(
                broken.resolve('{{missingSecret}}'),
                /\{\{secret:fake\/does-not-exist\}\}/,
            );

            const secretStorage = await lenient.forEnvironment('secret-storage');
            assert.equal(secretStorage.get('ok'), 'yes');
        } finally {
            lenient.dispose();
        }
    });

    test('loadForgeEnvironment loads one environment and exposes resolved headers', async () => {
        const loaded = await loadForgeEnvironment({
            workspaceFolder: workspace,
            environment: 'dev',
        });

        try {
            assert.equal(loaded.environment, 'dev');
            assert.equal(loaded.env.resolve('{{baseUrl}}'), 'https://api.example.test');
            assert.equal(loaded.headers.Authorization, 'Bearer super-secret');
        } finally {
            loaded.dispose();
        }
    });
});
