import type { Model, Api, SimpleStreamOptions } from '@earendil-works/pi-ai';
import type { PiAiRequestHeaderContext } from './types.ts';
export interface CacheKeyRequest extends PiAiRequestHeaderContext {
    /** Process-local equality token. Never log or persist it. */
    readonly routeScope: string;
}
export type CacheKeyContribution = (request: CacheKeyRequest, key: string) => string | undefined;
export declare function withCacheKey(options: SimpleStreamOptions, model: Model<Api>, request: PiAiRequestHeaderContext, contribute?: CacheKeyContribution): SimpleStreamOptions;
//# sourceMappingURL=cache-key.d.ts.map