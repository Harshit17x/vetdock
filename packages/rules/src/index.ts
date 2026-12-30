import type { Rule } from "@vetdock/core";
import { vdApp001ExposedSecrets } from "./app/VD-APP-001-exposed-secrets.js";
import { vdApp002SupabaseRls } from "./app/VD-APP-002-supabase-rls.js";
import { vdApp003UnauthApiRoute } from "./app/VD-APP-003-unauth-api-route.js";
import { vdApp004WildcardCors } from "./app/VD-APP-004-wildcard-cors.js";
import { vdApp005InjectionSinks } from "./app/VD-APP-005-injection-sinks.js";
import { editDistance, typosquatTarget, vdApp006TyposquatDependency } from "./app/VD-APP-006-typosquat-dependency.js";
import { vdApp007OpenFirebaseRules } from "./app/VD-APP-007-open-firebase-rules.js";
import { vdApp008UnsignedPaymentWebhook } from "./app/VD-APP-008-unsigned-payment-webhook.js";
import {
  collectDeclaredDependencies,
  isDependencyManifest,
  normalizePypiName,
  type DeclaredDependency,
  type Ecosystem,
} from "./utils/dependencies.js";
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

export const RULES_VERSION = "0.2.0";

export {
  vdApp001ExposedSecrets,
  vdApp002SupabaseRls,
  vdApp003UnauthApiRoute,
  vdApp004WildcardCors,
  vdApp005InjectionSinks,
  vdApp006TyposquatDependency,
  vdApp007OpenFirebaseRules,
  vdApp008UnsignedPaymentWebhook,
  collectDeclaredDependencies,
  isDependencyManifest,
  normalizePypiName,
  editDistance,
  typosquatTarget,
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
export type { FileContextRotEstimate, McpServerContextRotEstimate, DeclaredDependency, Ecosystem };

export const APP_RULES: readonly Rule[] = Object.freeze([
  vdApp001ExposedSecrets,
  vdApp002SupabaseRls,
  vdApp003UnauthApiRoute,
  vdApp004WildcardCors,
  vdApp005InjectionSinks,
  vdApp006TyposquatDependency,
  vdApp007OpenFirebaseRules,
  vdApp008UnsignedPaymentWebhook,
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
