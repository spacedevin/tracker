#!/usr/bin/env node
/**
 * Lines of code I wrote, per repo per month, from a bare clone of each repo's default branch (git log --numstat; lockfiles
 * and vendored files skipped, clone deleted after), plus an estimate for work the API can't see: private org work on this account (restricted
 * contributions) and the stretch where 9-5 work lived on a separate account. Writes data/lines.json, saving as it goes;
 * build-timeline.mjs reads it.
 *   GITHUB_TOKEN=$(gh auth token) node scripts/build-lines.mjs [--refresh] [--max-age-days 7] [--jobs 8]
 */
import { readFileSync, writeFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "data/lines.json");
const TIMELINE = join(ROOT, "data/timeline.json");
const args = process.argv.slice(2);
const refresh = args.includes("--refresh");
const maxAgeDays = Number(args[args.indexOf("--max-age-days") + 1]) || 7;
// Clones in flight at once; each is a full bare clone, so lower this when disk is tight.
const jobs = Number(args[args.indexOf("--jobs") + 1]) || 8;
const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "";
if (!token) throw new Error("GITHUB_TOKEN is required");

const USER = "spacedevin";
const LOGINS = ["spacedevin", "arzynik", "knoeone", "space-aeg"];
const EMAILS = ["space@ae.studio", "devin@ae.studio", "space@aegpresents.com", "arzynik@gmail.com", "arzynik@devin-4.local", "devin@crunchbutton.com",
  "git@arzynik.com", "github@arzynik.com", "27974+spacedevin@users.noreply.github.com", "spacedevin@users.noreply.github.com",
  "arzynik@users.noreply.github.com", "79332287+arzynik@users.noreply.github.com", "knoeone@users.noreply.github.com"];
const OWNERS = ["spacedevin", "arzynik", "knoeone"];
// Agents that commit on my behalf; they only count in repos my own accounts own.
const TOOL_EMAILS = [/^v0\[bot\]@/, /^it\+v0agent@vercel\.com$/, /figma\[bot\]@/, /@builder\.io$/, /vercel\[bot\]@/, /^git@stackblitz\.com$/, /cursoragent@/];
// One commit's additions (and deletions) count up to this many lines, so vendored drops and lockfiles don't dominate.
const CAP_PER_COMMIT = 3000;

// Work on accounts and orgs the token can't read. Rate = lines per contribution measured over the last 12 months.
const HIDDEN = {
  // AEG (Nov 2023 - Feb 2026) on a separate GitHub account: none of it is visible, so assume the visible work rate below.
  separate: { from: "2023-11", to: "2026-02", project: "work-aeg-presents", note: "AEG Presents on a separate work account; assumes the median monthly rate of the visible period" },
  // After AEG: my own private repos in knoeone, dune, tish, nihmbus, hypery and popcraft orgs the token can't read.
  // GitHub only reports how many contributions; they count toward the total, not any one project.
  visible: { from: "2026-03", project: null, note: "restricted (private org) contributions above my personal baseline" },
  // Months before the switch give the baseline of restricted contributions that aren't work.
  baseline: { from: "2023-11", to: "2026-01" },
};

const UA = "spacedevin-tracker/1.0 (+https://github.com/spacedevin/tracker)";
const headers = { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": UA, "Content-Type": "application/json" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const months = (from, to) => { const out = []; let [y, m] = from.split("-").map(Number); const [ty, tm] = to.split("-").map(Number); while (y < ty || (y === ty && m <= tm)) { out.push(`${y}-${String(m).padStart(2, "0")}`); if (++m > 12) { m = 1; y++; } } return out; };
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : 0; };

// Writes what's been fetched so far; called before every long wait so a stopped run keeps its progress.
let checkpoint = () => {};

async function graphql(query, variables = {}) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch("https://api.github.com/graphql", { method: "POST", headers, body: JSON.stringify({ query, variables }) });
    const body = res.status === 200 ? await res.json() : null;
    const limited = res.status === 403 || res.status === 429 || Boolean(body?.errors?.some((e) => e.type === "RATE_LIMITED"));
    if ((limited || !body) && attempt < 6) {
      const reset = Number(res.headers.get("x-ratelimit-reset")) * 1000;
      const wait = Number(res.headers.get("retry-after")) * 1000 || (limited && reset > Date.now() ? reset - Date.now() + 1000 : 15000 * (attempt + 1));
      checkpoint();
      process.stderr.write(`  graphql ${res.status}${limited ? " rate limited" : ""}, waiting ${Math.round(wait / 1000)}s\n`);
      await sleep(wait);
      continue;
    }
    const rl = body?.data?.rateLimit;
    if (rl && rl.remaining < 50) {
      checkpoint();
      process.stderr.write(`  ${rl.remaining} points left, pausing until ${rl.resetAt}\n`);
      await sleep(Math.max(0, Date.parse(rl.resetAt) - Date.now() + 1000));
    }
    return body;
  }
}

// Generated and vendored files that would otherwise count as written code.
const SKIP = /(^|\/)(node_modules|vendor|dist|build|\.next|Pods)\/|(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|Gemfile\.lock|composer\.lock|poetry\.lock|go\.sum)$|\.min\.(js|css)$|\.map$/;
const run = (cmd, argv, opts = {}) => new Promise((res, rej) => execFile(cmd, argv, { maxBuffer: 1 << 30, timeout: 15 * 60e3, ...opts }, (e, out) => (e ? rej(e) : res(out))));

// Bare-clone the default branch, tally my commits' numstat by month, delete the clone.
async function history(full) {
  const [o] = full.split("/");
  const own = OWNERS.includes(o.toLowerCase());
  const mine = (email) => EMAILS.includes(email) || LOGINS.some((l) => email.endsWith(`+${l}@users.noreply.github.com`) || email === `${l}@users.noreply.github.com`) ||
    (own && TOOL_EMAILS.some((re) => re.test(email)));
  const dir = mkdtempSync(join(tmpdir(), "lines-"));
  try {
    try {
      await run("git", ["clone", "--bare", "--single-branch", "--no-tags", "-q", `https://x-access-token:${token}@github.com/${full}.git`, dir], { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
    } catch (e) {
      if (/not found|repository .* does not exist|Authentication failed|access denied/i.test(String(e.stderr || e.message))) return { status: 404, months: {}, total: 0 };
      throw new Error(`${full}: ${String(e.stderr || e.message).trim().split("\n").pop()}`);
    }
    let log;
    try { log = await run("git", ["-C", dir, "log", "HEAD", "--no-merges", "--numstat", "--format=@@%aI\t%ae"]); }
    catch { return { status: 204, months: {}, total: 0 }; }
    const months = {};
    let total = 0, cur = null, add = 0, del = 0;
    const flush = () => { if (!cur) return; const m = (months[cur] ||= [0, 0, 0]); m[0] += Math.min(add, CAP_PER_COMMIT); m[1] += Math.min(del, CAP_PER_COMMIT); m[2] += 1; };
    for (const line of log.split("\n")) {
      if (line.startsWith("@@")) {
        flush(); total++; add = del = 0;
        const [date, email] = line.slice(2).split("\t");
        cur = mine((email || "").toLowerCase()) ? date.slice(0, 7) : null;
      } else if (cur && line) {
        const [a, d, path] = line.split("\t");
        if (a === "-" || SKIP.test(path || "")) continue;
        add += Number(a) || 0; del += Number(d) || 0;
      }
    }
    flush();
    return { status: 200, months, total };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function contributions(from, to, fields) {
  const body = await graphql(`{ user(login: "${USER}") { contributionsCollection(from: "${from}", to: "${to}") { ${fields} } } }`);
  return body?.data?.user?.contributionsCollection || null;
}

async function restricted(from, to) {
  const out = {};
  for (const m of months(from, to)) {
    const [y, mm] = m.split("-").map(Number);
    const next = mm === 12 ? `${y + 1}-01` : `${y}-${String(mm + 1).padStart(2, "0")}`;
    out[m] = (await contributions(`${m}-01T00:00:00Z`, `${next}-01T00:00:00Z`, "restrictedContributionsCount"))?.restrictedContributionsCount ?? 0;
  }
  return out;
}

// Restricted contributions also count PRs, reviews and issues; this is the share of my visible contributions that are commits.
async function commitShare(from) {
  const c = await contributions(`${from}-01T00:00:00Z`, new Date().toISOString(), "totalCommitContributions totalPullRequestContributions totalPullRequestReviewContributions totalIssueContributions totalRepositoryContributions");
  if (!c) return 1;
  const all = c.totalCommitContributions + c.totalPullRequestContributions + c.totalPullRequestReviewContributions + c.totalIssueContributions + c.totalRepositoryContributions;
  return all ? c.totalCommitContributions / all : 1;
}

async function main() {
  const prev = existsSync(OUT) ? JSON.parse(readFileSync(OUT, "utf8")) : { repos: {} };
  const timeline = JSON.parse(readFileSync(TIMELINE, "utf8"));
  const repos = [...new Set(timeline.projects.flatMap((p) => p.repos || []))].sort();
  const fresh = (r) => !refresh && r?.source === "git" && Date.now() - Date.parse(r.fetchedAt) < maxAgeDays * 864e5;
  const result = {};
  const todo = repos.filter((full) => { if (fresh(prev.repos[full])) { result[full] = prev.repos[full]; return false; } return true; });
  process.stderr.write(`lines: ${repos.length} repos, ${todo.length} to fetch\n`);
  checkpoint = () => writeFileSync(OUT, JSON.stringify({ ...prev, generatedAt: new Date().toISOString().slice(0, 19) + "Z", partial: true, repos: { ...prev.repos, ...result } }, null, 1) + "\n");
  let done = 0;
  for (let i = 0; i < todo.length; i += jobs) {
    await Promise.all(todo.slice(i, i + jobs).map(async (full) => {
      try {
        const r = await history(full);
        result[full] = { fetchedAt: new Date().toISOString(), source: "git", status: r.status, total: r.total, months: r.months };
      } catch (e) {
        process.stderr.write(`  ${e.message}\n`);
        if (prev.repos[full]) result[full] = prev.repos[full];
      }
      done++;
    }));
    { checkpoint(); process.stderr.write(`  ${done}/${todo.length}\n`); }
  }

  const now = new Date().toISOString().slice(0, 7);
  const r = await restricted(HIDDEN.baseline.from, now);
  const byMonth = {};
  for (const x of Object.values(result)) for (const [m, [a, d, c]] of Object.entries(x.months)) { const t = (byMonth[m] ||= [0, 0, 0]); t[0] += a; t[1] += d; t[2] += c; }
  // Typical commit size: median lines-per-commit over every repo-month of the last year (the mean is one monorepo).
  const yearAgo = months("2000-01", now).at(-12);
  const last12 = new Set(months(yearAgo, now));
  const perCommit = median(Object.values(result).flatMap((x) => Object.entries(x.months).filter(([m, [, , c]]) => last12.has(m) && c > 0).map(([, [a, , c]]) => a / c)));
  const share = await commitShare(yearAgo);
  const perContribution = Math.round(perCommit * share);
  const baseline = median(months(HIDDEN.baseline.from, HIDDEN.baseline.to).map((m) => r[m] || 0));
  const work = {};
  for (const m of months(HIDDEN.visible.from, now)) work[m] = Math.max(0, (r[m] || 0) - baseline);
  const workRate = median(Object.values(work));
  const est = {};
  for (const m of months(HIDDEN.separate.from, HIDDEN.separate.to)) est[m] = Math.round(workRate * perContribution);
  for (const [m, n] of Object.entries(work)) est[m] = Math.round(n * perContribution);
  const hosts = {};
  for (const p of [HIDDEN.separate, HIDDEN.visible]) if (p.project) hosts[p.project] = months(p.from, p.to || now).reduce((n, m) => n + (est[m] || 0), hosts[p.project] || 0);

  const out = {
    generatedAt: new Date().toISOString().slice(0, 19) + "Z",
    logins: LOGINS, capPerCommit: CAP_PER_COMMIT,
    estimate: {
      hosts, linesPerCommit: Math.round(perCommit), commitShare: Math.round(share * 100) / 100, linesPerContribution: perContribution, restrictedBaseline: baseline, workContributionsPerMonth: workRate,
      periods: [{ ...HIDDEN.separate }, { ...HIDDEN.visible, to: now }],
      restricted: r, months: est, added: Object.values(est).reduce((a, b) => a + b, 0),
    },
    repos: result,
  };
  writeFileSync(OUT, JSON.stringify(out, null, 1) + "\n");
  const measured = Object.values(byMonth).reduce((n, [a]) => n + a, 0);
  process.stderr.write(`wrote ${OUT}: measured ${measured.toLocaleString()} lines added across ${Object.keys(result).length} repos; ` +
    `estimated ${out.estimate.added.toLocaleString()} hidden (${perContribution} lines/contribution, baseline ${baseline}/mo, work ${workRate}/mo)\n`);
}
main().catch((e) => { console.error(e); process.exit(1); });
