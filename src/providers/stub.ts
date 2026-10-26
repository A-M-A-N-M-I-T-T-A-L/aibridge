import type { AuthData, ProviderDefinition, ProviderDefinition as PD } from "../core/types.js";

export interface StubSpec {
  id: string;
  name: string;
  loginUrl: string;
  models: readonly string[];
  defaultModel: string;
  notes?: string;
}

/**
 * Placeholders for providers whose adapters are not implemented yet.
 * They are exported so `websession list` shows the roadmap and the
 * registry/Gateway can name them, but all sessions/calls throw.
 */
export function stubProvider(spec: StubSpec): ProviderDefinition {
  const msg = `Provider '${spec.id}' is on the websession roadmap but not implemented yet. See research/providers/*.md for its status.`;
  return {
    id: spec.id,
    name: spec.name,
    loginUrl: spec.loginUrl,
    models: spec.models,
    defaultModel: spec.defaultModel,
    notes: spec.notes,
    beta: true,
    async isLoggedIn(): Promise<boolean> { return false; },
    async capture(): Promise<AuthData> { throw new Error(msg); },
    async validate(): Promise<void> { throw new Error(msg); },
    async *chat(): AsyncGenerator<never, never> { throw new Error(msg); yield null as never; },
  } satisfies PD;
}
