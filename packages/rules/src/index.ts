import type { Rule } from "@vetdock/core";
import { vdApp001ExposedSecrets } from "./app/VD-APP-001-exposed-secrets.js";
import { vdApp002SupabaseRls } from "./app/VD-APP-002-supabase-rls.js";
import { vdApp003UnauthApiRoute } from "./app/VD-APP-003-unauth-api-route.js";
import { vdApp004WildcardCors } from "./app/VD-APP-004-wildcard-cors.js";
import { vdApp005InjectionSinks } from "./app/VD-APP-005-injection-sinks.js";
import {
  analyzeContextRot,
  estimateFileContextRot,
  estimateMcpServers,
  type FileContextRotEstimate,
  type McpServerContextRotEstimate,
} from "./mcp/context-rot-estimator.js";
import { vdMcp001HiddenPromptInjection } from "./mcp/VD-MCP-001-hidden-prompt-injection.js";
import { vdMcp002ToolPoisoning } from "./mcp/VD-MCP-002-tool-poisoning.js";
import { vdMcp003CredentialStoreAccess } from "./mcp/VD-MCP-003-credential-store-access.js";
import { vdMcp004CovertExfiltration } from "./mcp/VD-MCP-004-covert-exfiltration.js";
import { vdMcp005ContextRotBloat } from "./mcp/VD-MCP-005-context-rot-bloat.js";
import { vdMcp006McpPathTraversal } from "./mcp/VD-MCP-006-mcp-path-traversal.js";

export const RULES_VERSION = "0.1.0";

export {
  vdApp001ExposedSecrets,
  vdApp002SupabaseRls,
  vdApp003UnauthApiRoute,
  vdApp004WildcardCors,
  vdApp005InjectionSinks,
  vdMcp001HiddenPromptInjection,
  vdMcp002ToolPoisoning,
  vdMcp003CredentialStoreAccess,
  vdMcp004CovertExfiltration,
  vdMcp005ContextRotBloat,
  vdMcp006McpPathTraversal,
  analyzeContextRot,
  estimateFileContextRot,
  estimateMcpServers,
};
export type { FileContextRotEstimate, McpServerContextRotEstimate };

export const APP_RULES: readonly Rule[] = Object.freeze([
  vdApp001ExposedSecrets,
  vdApp002SupabaseRls,
  vdApp003UnauthApiRoute,
  vdApp004WildcardCors,
  vdApp005InjectionSinks,
]);

export const MCP_RULES: readonly Rule[] = Object.freeze([
  vdMcp001HiddenPromptInjection,
  vdMcp002ToolPoisoning,
  vdMcp003CredentialStoreAccess,
  vdMcp004CovertExfiltration,
  vdMcp005ContextRotBloat,
  vdMcp006McpPathTraversal,
]);

export const BUILTIN_RULES: readonly Rule[] = Object.freeze([...APP_RULES, ...MCP_RULES]);

export const ALL_RULES: readonly Rule[] = BUILTIN_RULES;
