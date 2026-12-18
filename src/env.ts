/**
 * HTTP Forge workspace environment loader for Playwright.
 *
 * Node-only. Uses the same core services as the CLI/MCP runtime so Playwright
 * tests resolve `.http-forge/assets/environments` variables, globals, dynamic
 * variables, and `{{secret:...}}` tokens through the same pipeline as HTTP Forge.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import {
    createNodeContainer,
    SecretResolverRegistry,
    ServiceIdentifiers,
    UrlBuilder,
    type IEnvironmentConfigService,
    type RequestConfig,
    type ServiceContainer,
} from '@http-forge/core';

import { ForgeEnv } from './forge-env';

export interface ForgeRuntimeOptions {
    /** Workspace root containing `.http-forge/http-forge.config.json`. */
    workspaceFolder: string;
    /** Optional shared secret-value cache. Defaults to one cache per runtime. */
    cache?: Map<string, string>;
    /**
     * Continue when an environment declares VS Code SecretStorage
     * `secretVariables` or contains an unresolved `{{secret:...}}` token.
     * Defaults to `false` so missing secrets fail the test run.
     */
    allowUnresolvedSecrets?: boolean;
    /** Sink for the unsupported `secretVariables` warning when continuing without secrets. */
    logger?: (message: string) => void;
}

export interface ForgeVariableScope {
    get(key: string): string | undefined;
    set(key: string, value: string): void;
    has(key: string): boolean;
    unset(key: string): void;
    toObject(): Record<string, string>;
    replaceIn(template: string): string;
}

/** Minimal `pm` facade for environment/global access in Playwright tests. */
export interface ForgePmFacade {
    environment: ForgeVariableScope;
    variables: ForgeVariableScope;
    globals: ForgeVariableScope;
}

/** Request settings derived from `http-forge.config.json > request`. */
export interface ForgeRequestSettings {
    timeout: number;
    ignoreHTTPSErrors: boolean;
    maxRedirects: number;
}

/** Playwright client certificate with secrets resolved to inline content. */
export interface ForgeClientCertificate {
    origin: string;
    cert?: Buffer;
    key?: Buffer;
    pfx?: Buffer;
    passphrase?: string;
}

interface EnvironmentData {
    name: string;
    variables: Record<string, string>;
    globalVariables: Record<string, string>;
    secretTokens: Record<string, string>;
    headers: Record<string, string>;
    environmentNames: string[];
    requestSettings: ForgeRequestSettings;
    clientCertificates: ForgeClientCertificate[];
}

type CertificateMapping = NonNullable<RequestConfig['certificates']>[number];
type DefaultTlsConfig = NonNullable<RequestConfig['tls']>;

function collectSecretTokens(input: unknown, out: Set<string>): void {
    if (typeof input === 'string') {
        const pattern = /\{\{(secret:[^}]+)\}\}/g;
        let match: RegExpExecArray | null;
        while ((match = pattern.exec(input)) !== null) {
            const expression = match[1].trim();
            const token = expression.split('|')[0].trim();
            if (token.startsWith('secret:')) {
                out.add(token);
            }
        }
        return;
    }

    if (Array.isArray(input)) {
        for (const item of input) {
            collectSecretTokens(item, out);
        }
        return;
    }

    if (input && typeof input === 'object') {
        for (const value of Object.values(input as Record<string, unknown>)) {
            collectSecretTokens(value, out);
        }
    }
}

function hasDefaultTlsMaterial(tls: DefaultTlsConfig): boolean {
    return Boolean(tls.certPath || tls.keyPath || tls.pfxPath);
}

/**
 * Environment facade for one test. Writes are in-memory and scoped to this
 * instance, so parallel tests in the same worker do not leak variable changes.
 */
export class ForgeEnvironment extends ForgeEnv {
    readonly name: string;
    readonly pm: ForgePmFacade;
    readonly requestSettings: ForgeRequestSettings;
    readonly clientCertificates: ForgeClientCertificate[];

    private readonly environmentNames: string[];
    private readonly envConfig: IEnvironmentConfigService;
    private readonly secretRegistry: SecretResolverRegistry;
    private readonly secretCache: Map<string, string>;
    private readonly secretTokens: Record<string, string>;
    private readonly defaultHeaders: Record<string, string>;
    private readonly globalVariables: Record<string, string>;
    private readonly coreUrlBuilder = new UrlBuilder();

    constructor(
        envConfig: IEnvironmentConfigService,
        secretRegistry: SecretResolverRegistry,
        secretCache: Map<string, string>,
        data: EnvironmentData,
    ) {
        super({ ...data.globalVariables, ...data.variables });
        this.name = data.name;
        this.environmentNames = [...data.environmentNames];
        this.requestSettings = { ...data.requestSettings };
        this.clientCertificates = data.clientCertificates.map(certificate => ({ ...certificate }));
        this.envConfig = envConfig;
        this.secretRegistry = secretRegistry;
        this.secretCache = secretCache;
        this.secretTokens = { ...data.secretTokens };
        this.defaultHeaders = { ...data.headers };
        this.globalVariables = { ...data.globalVariables };
        this.pm = this.createPmFacade();
    }

    /** Default headers with variables and secrets resolved. */
    get headers(): Record<string, string> {
        return this.resolveObject(this.defaultHeaders);
    }

    override getActiveEnvironment(): string {
        return this.name;
    }

    override setActiveEnvironment(name: string): void {
        throw new Error(
            `ForgeEnvironment "${this.name}" is fixed for this test. ` +
            `Use test.use({ forgeEnvironment: "${name}" }) to run against another environment.`,
        );
    }

    override getEnvironments(): string[] {
        return [...this.environmentNames];
    }

    override resolve(template: string): string {
        return this.resolveWithExtra(template, this.secretTokens);
    }

    override resolveObject<T>(obj: T): T {
        return this.resolveValue(obj, this.secretTokens) as T;
    }

    override resolvePath(urlPattern: string, params: Record<string, string> = {}): string {
        return this.buildUrl(urlPattern, { params });
    }

    override buildUrl(
        urlPattern: string,
        options: {
            params?: Record<string, string>;
            query?: Record<string, string>;
        } = {},
    ): string {
        return this.coreUrlBuilder.buildUrl(
            this.resolve(urlPattern),
            this.resolveRecord(options.params),
            this.resolveRecord(options.query),
        );
    }

    /** Resolve `{{secret:...}}` tokens found directly in the supplied value. */
    async resolveSecrets<T>(input: T): Promise<T> {
        const tokens = await this.secretRegistry.resolveSecretTokens(input, this.secretCache);
        return this.resolveValue(input, { ...this.secretTokens, ...tokens }) as T;
    }

    getGlobals(): Record<string, string> {
        return { ...this.globalVariables };
    }

    getVariablesMap(): Map<string, string> {
        return this.variables;
    }

    setGlobal(key: string, value: string): void {
        this.globalVariables[key] = value;
        this.set(key, value);
    }

    unsetGlobal(key: string): void {
        delete this.globalVariables[key];
        super.delete(key);
    }

    override delete(key: string): void {
        super.delete(key);
        delete this.globalVariables[key];
    }

    private resolveWithExtra(input: string, extra: Record<string, string>): string {
        return this.envConfig.resolveVariablesWithExtra(
            input,
            { ...extra, ...this.getAll() },
            this.name,
        );
    }

    private resolveValue(value: unknown, extra: Record<string, string>): unknown {
        if (typeof value === 'string') {
            return this.resolveWithExtra(value, extra);
        }

        if (Array.isArray(value)) {
            return value.map(item => this.resolveValue(item, extra));
        }

        if (value && typeof value === 'object') {
            const resolved: Record<string, unknown> = {};
            for (const [key, item] of Object.entries(value)) {
                resolved[key] = this.resolveValue(item, extra);
            }
            return resolved;
        }

        return value;
    }

    private resolveRecord(record?: Record<string, string>): Record<string, string> {
        if (!record) {
            return {};
        }

        const resolved: Record<string, string> = {};
        for (const [key, value] of Object.entries(record)) {
            resolved[key] = this.resolve(value);
        }
        return resolved;
    }

    private createPmFacade(): ForgePmFacade {
        return {
            environment: this.createScope({
                get: key => this.get(key),
                set: (key, value) => this.set(key, value),
                has: key => this.has(key),
                unset: key => this.delete(key),
                toObject: () => this.getAll(),
            }),
            variables: this.createScope({
                get: key => this.get(key),
                set: (key, value) => this.set(key, value),
                has: key => this.has(key),
                unset: key => this.delete(key),
                toObject: () => this.getAll(),
            }),
            globals: this.createScope({
                get: key => this.globalVariables[key],
                set: (key, value) => this.setGlobal(key, value),
                has: key => Object.prototype.hasOwnProperty.call(this.globalVariables, key),
                unset: key => this.unsetGlobal(key),
                toObject: () => this.getGlobals(),
            }),
        };
    }

    private createScope(operations: {
        get: (key: string) => string | undefined;
        set: (key: string, value: string) => void;
        has: (key: string) => boolean;
        unset: (key: string) => void;
        toObject: () => Record<string, string>;
    }): ForgeVariableScope {
        return {
            get: operations.get,
            set: operations.set,
            has: operations.has,
            unset: operations.unset,
            toObject: operations.toObject,
            replaceIn: template => this.resolve(template),
        };
    }
}

/** Owns the core service container for one Playwright worker. */
export class ForgeRuntime {
    private readonly container: ServiceContainer;
    private readonly envConfig: IEnvironmentConfigService;
    private readonly secretRegistry: SecretResolverRegistry;
    private readonly cache: Map<string, string>;
    private readonly options: ForgeRuntimeOptions;
    private readonly requestConfig: RequestConfig;
    private readonly dataCache = new Map<string, EnvironmentData>();

    readonly environmentNames: string[];

    constructor(options: ForgeRuntimeOptions) {
        if (!options?.workspaceFolder) {
            throw new Error('ForgeRuntime requires a workspaceFolder.');
        }

        this.options = options;
        this.container = createNodeContainer(options.workspaceFolder);
        this.envConfig = this.container.environmentConfig;
        this.requestConfig = this.container.config.getRequestConfig();
        this.secretRegistry = this.container.resolve<SecretResolverRegistry>(
            ServiceIdentifiers.SecretResolverRegistry,
        );
        this.cache = options.cache ?? new Map<string, string>();
        this.environmentNames = this.envConfig.getEnvironmentNames();
    }

    async forEnvironment(environment?: string): Promise<ForgeEnvironment> {
        const name = this.resolveEnvironmentName(environment);
        const data = await this.loadEnvironment(name);
        return new ForgeEnvironment(this.envConfig, this.secretRegistry, this.cache, data);
    }

    dispose(): void {
        this.dataCache.clear();
        this.container.dispose();
    }

    private resolveEnvironmentName(requested?: string): string {
        const explicit = requested?.trim();
        const fromProcess = process.env.HTTP_FORGE_ENV?.trim();
        const configuredDefault = this.container.config.getEnvironmentsConfig().default;
        const name = explicit || fromProcess || configuredDefault;

        if (!name) {
            throw new Error(
                `No environment selected. Available environments: ${this.describeEnvironments()}. ` +
                'Set test.use({ forgeEnvironment: "<name>" }) or HTTP_FORGE_ENV.',
            );
        }

        const match = this.environmentNames.find(env => env === name)
            ?? this.environmentNames.find(env => env.toLowerCase() === name.toLowerCase());
        if (!match) {
            throw new Error(
                `Environment "${name}" was not found in ${this.container.config.getEnvironmentsPath()}. ` +
                `Available environments: ${this.describeEnvironments()}.`,
            );
        }
        return match;
    }

    private describeEnvironments(): string {
        return this.environmentNames.length > 0 ? this.environmentNames.join(', ') : '(none)';
    }

    private buildClientCertificates(
        environmentName: string,
        variables: Record<string, string>,
        globalVariables: Record<string, string>,
        headers: Record<string, string>,
        secretTokens: Record<string, string>,
    ): ForgeClientCertificate[] {
        const mappings = (this.requestConfig.certificates ?? [])
            .filter(mapping => mapping.enabled !== false);
        const matched = new Map<string, CertificateMapping | DefaultTlsConfig>();
        const candidates = new Set<string>();

        for (const value of [
            ...Object.values(variables),
            ...Object.values(globalVariables),
            ...Object.values(headers),
        ]) {
            if (typeof value !== 'string') {
                continue;
            }
            const candidate = value.trim();
            if (/^https?:\/\//i.test(candidate)) {
                candidates.add(candidate);
            }
        }

        for (const candidate of candidates) {
            let url: URL;
            try {
                url = new URL(candidate);
            } catch {
                continue;
            }
            const mapping = this.findCertificateMapping(url, mappings);
            if (mapping && !matched.has(url.origin)) {
                matched.set(url.origin, mapping);
            }
        }

        const defaultTls = this.requestConfig.tls;
        const baseUrl = variables.baseUrl ?? globalVariables.baseUrl;
        if (defaultTls && hasDefaultTlsMaterial(defaultTls) && baseUrl) {
            try {
                const url = new URL(baseUrl);
                if (!matched.has(url.origin)) {
                    matched.set(url.origin, defaultTls);
                }
            } catch {
                // Ignore malformed baseUrl; a concrete env variable URL will still match.
            }
        }

        const certificates: ForgeClientCertificate[] = [];
        for (const [origin, mapping] of matched) {
            if (!mapping.certPath && !mapping.keyPath && !mapping.pfxPath) {
                continue;
            }

            const pfx = mapping.pfxPath
                ? this.readCertificateValue(environmentName, mapping.pfxPath, 'pfx', secretTokens)
                : undefined;
            const cert = pfx
                ? undefined
                : this.readCertificateValue(environmentName, mapping.certPath, 'certificate', secretTokens);
            const key = pfx
                ? undefined
                : this.readCertificateValue(environmentName, mapping.keyPath, 'private key', secretTokens);

            if (!pfx && (!cert || !key)) {
                const message = `Client certificate for ${origin} requires certPath and keyPath, or pfxPath.`;
                if (this.options.allowUnresolvedSecrets) {
                    this.log(message);
                    continue;
                }
                throw new Error(message);
            }

            let passphrase: string | undefined;
            if (mapping.passphrase) {
                const resolved = this.resolveConfigValue(environmentName, mapping.passphrase, secretTokens);
                if (resolved.includes('{{')) {
                    const message = `Unresolved secret token in client certificate passphrase for ${origin}.`;
                    if (this.options.allowUnresolvedSecrets) {
                        this.log(message);
                    } else {
                        throw new Error(message);
                    }
                } else {
                    passphrase = resolved;
                }
            }

            certificates.push({ origin, cert, key, pfx, passphrase });
        }

        return certificates;
    }

    private findCertificateMapping(
        url: URL,
        mappings: CertificateMapping[],
    ): CertificateMapping | undefined {
        const exact = mappings.find(mapping => {
            const host = String(mapping.host ?? '').trim().toLowerCase();
            return host !== '' && host !== '*' && !host.startsWith('*.') && this.mappingMatchesHost(mapping, url);
        });
        return exact ?? mappings.find(mapping => this.mappingMatchesHost(mapping, url));
    }

    private mappingMatchesHost(mapping: CertificateMapping, url: URL): boolean {
        const hostPattern = String(mapping.host ?? '').trim().toLowerCase();
        if (!hostPattern) {
            return false;
        }

        const port = url.port ? Number(url.port) : 443;
        if (mapping.port != null && Number(mapping.port) !== port) {
            return false;
        }

        const hostname = url.hostname.toLowerCase();
        if (hostPattern === '*') {
            return true;
        }
        if (hostPattern.startsWith('*.')) {
            const suffix = hostPattern.slice(2);
            return hostname === suffix || hostname.endsWith(`.${suffix}`);
        }
        return hostname === hostPattern;
    }

    private readCertificateValue(
        environmentName: string,
        rawPath: string | undefined,
        label: string,
        secretTokens: Record<string, string>,
    ): Buffer | undefined {
        if (!rawPath) {
            return undefined;
        }

        const resolved = this.resolveConfigValue(environmentName, rawPath, secretTokens);
        if (resolved.includes('{{')) {
            const message = `Unresolved secret token in client ${label}: ${rawPath}`;
            if (this.options.allowUnresolvedSecrets) {
                this.log(message);
                return undefined;
            }
            throw new Error(message);
        }

        // Secret values are inline PEM/binary content, matching core's Node client.
        if (/\{\{secret:[^}]+\}\}/.test(rawPath) || resolved.includes('-----BEGIN')) {
            return Buffer.from(resolved, 'utf8');
        }

        const filePath = path.isAbsolute(resolved)
            ? resolved
            : path.resolve(this.container.config.getWorkspacePath(), resolved);
        try {
            return fs.readFileSync(filePath);
        } catch (error) {
            throw new Error(
                `Failed to read client ${label} file at ${filePath}: ` +
                `${error instanceof Error ? error.message : String(error)}`,
            );
        }
    }

    private resolveConfigValue(
        environmentName: string,
        raw: string,
        secretTokens: Record<string, string>,
    ): string {
        return this.envConfig.resolveVariablesWithExtra(raw, { ...secretTokens }, environmentName);
    }

    private async loadEnvironment(name: string): Promise<EnvironmentData> {
        const cached = this.dataCache.get(name);
        if (cached) {
            return cached;
        }

        const resolved = this.envConfig.getResolvedEnvironment(name);
        if (!resolved) {
            throw new Error(
                `Environment "${name}" could not be loaded. ` +
                `Available environments: ${this.describeEnvironments()}.`,
            );
        }

        const globalVariables = this.envConfig.getGlobalVariables();
        const headers = resolved.headers ?? {};
        const secretVariables = this.envConfig.getSharedConfig()?.environments?.[name]?.secretVariables ?? [];
        if (secretVariables.length > 0) {
            const message =
                `Environment "${name}" declares secretVariables (${secretVariables.join(', ')}) ` +
                'that are stored in VS Code SecretStorage. They are not available in a Node/Playwright process. ' +
                'Use {{secret:...}} tokens instead, or set allowUnresolvedSecrets: true to continue without them.';
            if (this.options.allowUnresolvedSecrets) {
                this.log(message);
            } else {
                throw new Error(message);
            }
        }

        const secretTokens = await this.secretRegistry.resolveSecretTokens(
            [resolved, globalVariables, headers, this.requestConfig],
            this.cache,
        );

        if (!this.options.allowUnresolvedSecrets) {
            const tokens = new Set<string>();
            collectSecretTokens(resolved, tokens);
            collectSecretTokens(globalVariables, tokens);
            collectSecretTokens(headers, tokens);
            collectSecretTokens(this.requestConfig, tokens);
            const unresolved = [...tokens].filter(
                token => !Object.prototype.hasOwnProperty.call(secretTokens, token),
            );
            if (unresolved.length > 0) {
                throw new Error(
                    `Unresolved secret token(s) in environment "${name}": ` +
                    `${unresolved.map(token => `{{${token}}}`).join(', ')}. ` +
                    'Check http-forge.config.json > secrets.providers and the requested secret paths.',
                );
            }
        }

        const requestSettings: ForgeRequestSettings = {
            timeout: this.requestConfig.timeout,
            ignoreHTTPSErrors: !this.requestConfig.strictSSL,
            maxRedirects: this.requestConfig.followRedirects ? this.requestConfig.maxRedirects : 0,
        };
        const clientCertificates = this.buildClientCertificates(
            name,
            resolved.variables,
            globalVariables,
            headers,
            secretTokens,
        );

        const data: EnvironmentData = {
            name,
            variables: { ...resolved.variables },
            globalVariables: { ...globalVariables },
            secretTokens,
            headers: { ...headers },
            environmentNames: [...this.environmentNames],
            requestSettings,
            clientCertificates,
        };
        this.dataCache.set(name, data);
        return data;
    }

    private log(message: string): void {
        (this.options.logger ?? console.warn)(message);
    }
}

export function createForgeRuntime(options: ForgeRuntimeOptions): ForgeRuntime {
    return new ForgeRuntime(options);
}

export interface LoadForgeEnvironmentOptions extends ForgeRuntimeOptions {
    /** Environment name. Defaults to `HTTP_FORGE_ENV`, then the config default. */
    environment?: string;
}

export interface LoadedForgeEnvironment {
    env: ForgeEnvironment;
    headers: Record<string, string>;
    environment: string;
    dispose(): void;
}

/** One-shot loader for scripts or tests that do not need a Playwright fixture. */
export async function loadForgeEnvironment(
    options: LoadForgeEnvironmentOptions,
): Promise<LoadedForgeEnvironment> {
    const runtime = createForgeRuntime(options);
    try {
        const env = await runtime.forEnvironment(options.environment);
        return {
            env,
            headers: env.headers,
            environment: env.name,
            dispose: () => runtime.dispose(),
        };
    } catch (error) {
        runtime.dispose();
        throw error;
    }
}
