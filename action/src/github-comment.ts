export const STICKY_COMMENT_MARKER = "<!-- vetdock-pr-comment -->";

export interface UpsertCommentParams {
  readonly apiUrl: string;
  readonly repository: string;
  readonly prNumber: number;
  readonly token: string;
  readonly markdownBody: string;
}

interface GitHubIssueComment {
  readonly id: number;
  readonly body?: string;
}

export function buildStickyCommentBody(markdownReport: string): string {
  return `${STICKY_COMMENT_MARKER}\n${markdownReport.trim()}\n`;
}

export async function upsertPullRequestComment(params: UpsertCommentParams): Promise<"created" | "updated"> {
  const [owner, repo] = params.repository.split("/");
  if (!owner || !repo) {
    throw new Error(`Invalid GITHUB_REPOSITORY value: "${params.repository}"`);
  }

  const base = params.apiUrl.replace(/\/+$/, "");
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${params.token}`,
    "User-Agent": "vetdock-action",
    "X-GitHub-Api-Version": "2022-11-28",
  };

  let existingId: number | undefined;
  for (let page = 1; page <= 5; page++) {
    const listUrl = `${base}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${params.prNumber}/comments?per_page=100&page=${page}`;
    const listRes = await fetch(listUrl, { headers, signal: AbortSignal.timeout(15_000) });
    if (!listRes.ok) {
      throw new Error(`GitHub comment lookup failed (HTTP ${listRes.status} ${listRes.statusText})`);
    }
    const comments = (await listRes.json()) as GitHubIssueComment[];
    const match = comments.find(
      (c) => typeof c.body === "string" && c.body.includes(STICKY_COMMENT_MARKER),
    );
    if (match) {
      existingId = match.id;
      break;
    }
    if (comments.length < 100) break;
  }

  const body = JSON.stringify({ body: buildStickyCommentBody(params.markdownBody) });
  if (existingId !== undefined) {
    const patchUrl = `${base}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/comments/${existingId}`;
    const patchRes = await fetch(patchUrl, {
      method: "PATCH",
      headers: { ...headers, "Content-Type": "application/json" },
      body,
      signal: AbortSignal.timeout(15_000),
    });
    if (!patchRes.ok) {
      throw new Error(`GitHub comment update failed (HTTP ${patchRes.status} ${patchRes.statusText})`);
    }
    return "updated";
  }

  const createUrl = `${base}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${params.prNumber}/comments`;
  const createRes = await fetch(createUrl, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body,
    signal: AbortSignal.timeout(15_000),
  });
  if (!createRes.ok) {
    throw new Error(`GitHub comment creation failed (HTTP ${createRes.status} ${createRes.statusText})`);
  }
  return "created";
}
