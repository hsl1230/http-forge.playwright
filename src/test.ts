/**
 * Playwright fixtures backed by the HTTP Forge workspace runtime.
 *
 * @example
 * ```ts
 * import { test, expect } from '@http-forge/playwright/test';
 *
 * test.use({ forgeEnvironment: 'TELUS_DEV' });
 *
 * test('list users', async ({ forge, request }) => {
 *     const response = await request.get(forge.buildUrl('{{baseUrl}}/users'));
 *     expect(response.ok()).toBeTruthy();
 * });
 * ```
 */

import { request as playwrightRequest, test as base, expect, type APIRequestContext } from '@playwright/test';

import {
    createForgeRuntime,
    type ForgeClientCertificate,
    type ForgeEnvironment,
    type ForgePmFacade,
    type ForgeRequestSettings,
    type ForgeRuntime,
    type ForgeVariableScope,
} from './env';

export interface ForgeTestOptions {
    /** Environment name from `.http-forge/assets/environments`. */
    forgeEnvironment: string | undefined;
}

export interface ForgeWorkerOptions {
    /** Workspace root containing `.http-forge/http-forge.config.json`. */
    forgeWorkspace: string;
}

export const test = base.extend<
    ForgeTestOptions & { forge: ForgeEnvironment; forgeRequest: APIRequestContext },
    ForgeWorkerOptions & { _forgeRuntime: ForgeRuntime }
>({
    forgeWorkspace: [process.cwd(), { option: true, scope: 'worker' }],
    forgeEnvironment: [undefined, { option: true }],
    _forgeRuntime: [async ({ forgeWorkspace }, use) => {
        const runtime = createForgeRuntime({ workspaceFolder: forgeWorkspace });
        await use(runtime);
        runtime.dispose();
    }, { scope: 'worker' }],
    forge: async ({ _forgeRuntime, forgeEnvironment }, use) => {
        await use(await _forgeRuntime.forEnvironment(forgeEnvironment));
    },
    forgeRequest: async ({ forge }, use) => {
        const context = await playwrightRequest.newContext({
            ignoreHTTPSErrors: forge.requestSettings.ignoreHTTPSErrors,
            timeout: forge.requestSettings.timeout,
            maxRedirects: forge.requestSettings.maxRedirects,
            extraHTTPHeaders: forge.headers,
            clientCertificates: forge.clientCertificates.length > 0
                ? forge.clientCertificates
                : undefined,
        });
        await use(context);
        await context.dispose();
    },
});

export { expect };
export type {
    ForgeClientCertificate,
    ForgeEnvironment,
    ForgePmFacade,
    ForgeRequestSettings,
    ForgeRuntime,
    ForgeVariableScope,
};
