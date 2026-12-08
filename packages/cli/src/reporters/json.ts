import type { ScanResult } from "@vetdock/core";

export function formatJsonReport(result: ScanResult): string {
  return JSON.stringify(result, null, 2);
}
