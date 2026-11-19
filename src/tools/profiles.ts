/** Per-provider/model tool protocol profiles (§6.1, §6.4). */
import type { ToolProfile, ToolDefinition } from "../core/architecture-types.js";

export interface ProfileOptions {
  streamArguments?: boolean;
  maxPromptChars?: number;
}

function schemaLine(tool: ToolDefinition): string {
  const desc = (tool.description ?? "").replace(/\s+/g, " ").slice(0, 160);
  return `<tool name="${tool.name}">${desc ? desc + " — " : ""}${JSON.stringify(tool.parameters ?? { type: "object" })}</tool>`;
}

export const XML_JSON_PROFILE: ToolProfile = {
  name: "xml-json",
  openTag: "<tool_call>",
  closeTag: "</tool_call>",
  resultOpen: (id, name) => `<tool_result id="${id}" name="${name}">`,
  resultClose: "</tool_result>",
  renderSchema: schemaLine,
  streamArguments: true,
  fenceTolerant: true,
  bareJsonFallback: false,
};

export const FENCED_JSON_PROFILE: ToolProfile = {
  name: "fenced-json",
  openTag: "```tool_call",
  closeTag: "```",
  resultOpen: (id, name) => `tool_result(${id}, ${name}):\n`,
  resultClose: "\n---",
  renderSchema: (tool) => `- ${tool.name}: ${JSON.stringify(tool.parameters ?? {})}`,
  streamArguments: true,
  fenceTolerant: true,
  bareJsonFallback: true,
};

export const COMPACT_PROFILE: ToolProfile = {
  name: "compact",
  openTag: "<<tool>>",
  closeTag: "<</tool>>",
  resultOpen: (id, name) => `<<result id=${id} name=${name}>>`,
  resultClose: "<</result>>",
  renderSchema: (tool) => `${tool.name}=${JSON.stringify(tool.parameters ?? {})}`,
  streamArguments: false,
  fenceTolerant: false,
  bareJsonFallback: false,
};

const REGISTRY: Record<string, ToolProfile> = {
  "xml-json": XML_JSON_PROFILE,
  "fenced-json": FENCED_JSON_PROFILE,
  compact: COMPACT_PROFILE,
};

/** Models that obey one profile markedly better than the default (§6.1). */
const MODEL_OVERRIDES: Array<{ match: RegExp; profile: string }> = [
  { match: /gpt|chatgpt|o[34]/i, profile: "xml-json" },
  { match: /deepseek/i, profile: "xml-json" },
  { match: /glm|zai/i, profile: "xml-json" },
  { match: /longcat/i, profile: "xml-json" },
  { match: /qwen/i, profile: "fenced-json" },
];

export function getProfile(name: string | undefined, providerId: string, model: string): ToolProfile {
  if (name && REGISTRY[name]) return REGISTRY[name];
  for (const rule of MODEL_OVERRIDES) {
    if (rule.match.test(model) || rule.match.test(providerId)) return REGISTRY[rule.profile]!;
  }
  return XML_JSON_PROFILE;
}

export function registerProfile(profile: ToolProfile): void {
  REGISTRY[profile.name] = profile;
}

export function withOptions(profile: ToolProfile, opts: ProfileOptions = {}): ToolProfile {
  return { ...profile, streamArguments: opts.streamArguments ?? profile.streamArguments };
}
