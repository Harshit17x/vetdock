import type { Rule } from "@vetdock/core";
import { vdApp001ExposedSecrets } from "./app/VD-APP-001-exposed-secrets.js";
import { vdApp002SupabaseRls } from "./app/VD-APP-002-supabase-rls.js";
import { vdApp003UnauthApiRoute } from "./app/VD-APP-003-unauth-api-route.js";
import { vdApp004WildcardCors } from "./app/VD-APP-004-wildcard-cors.js";
import { vdApp005InjectionSinks } from "./app/VD-APP-005-injection-sinks.js";

export const RULES_VERSION = "0.1.0";

export {
  vdApp001ExposedSecrets,
  vdApp002SupabaseRls,
  vdApp003UnauthApiRoute,
  vdApp004WildcardCors,
  vdApp005InjectionSinks,
};

export const APP_RULES: readonly Rule[] = Object.freeze([
  vdApp001ExposedSecrets,
  vdApp002SupabaseRls,
  vdApp003UnauthApiRoute,
  vdApp004WildcardCors,
  vdApp005InjectionSinks,
]);

export const ALL_RULES: readonly Rule[] = Object.freeze([...APP_RULES]);
