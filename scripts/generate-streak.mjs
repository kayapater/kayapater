import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const GRAPHQL_URL = "https://api.github.com/graphql";
const DAY_MS = 24 * 60 * 60 * 1000;

function parseUtcDate(date) {
  return new Date(`${date}T00:00:00Z`);
}

function toDateKey(date) {
  return date.toISOString().slice(0, 10);
}

function addUtcDays(date, days) {
  return new Date(date.getTime() + days * DAY_MS);
}

export function formatDate(date, currentDate) {
  const value = parseUtcDate(date);
  const current = parseUtcDate(currentDate);
  const options = {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  };

  if (value.getUTCFullYear() !== current.getUTCFullYear()) {
    options.year = "numeric";
  }

  return new Intl.DateTimeFormat("en-US", options).format(value);
}

export function formatRange(streak, currentDate) {
  const start = formatDate(streak.start, currentDate);
  const end = formatDate(streak.end, currentDate);
  return start === end ? start : `${start} - ${end}`;
}

export function calculateStats(contributions, currentDate) {
  const today = parseUtcDate(currentDate);
  const counts = new Map();

  for (const contribution of contributions) {
    if (
      typeof contribution?.date !== "string" ||
      !Number.isInteger(contribution?.contributionCount) ||
      contribution.contributionCount < 0
    ) {
      throw new TypeError("Invalid contribution entry.");
    }

    if (parseUtcDate(contribution.date) <= today) {
      counts.set(contribution.date, contribution.contributionCount);
    }
  }

  const dates = [...counts.keys()].sort();
  const firstDate = dates[0] ?? currentDate;
  let totalContributions = 0;
  let active = { start: currentDate, end: currentDate, length: 0 };
  let longest = { start: currentDate, end: currentDate, length: 0 };

  for (
    let date = parseUtcDate(firstDate);
    date <= today;
    date = addUtcDays(date, 1)
  ) {
    const dateKey = toDateKey(date);
    const count = counts.get(dateKey) ?? 0;
    totalContributions += count;

    if (count > 0) {
      if (active.length === 0) {
        active.start = dateKey;
      }
      active.end = dateKey;
      active.length += 1;

      if (active.length > longest.length) {
        longest = { ...active };
      }
    } else if (dateKey !== currentDate) {
      active = { start: currentDate, end: currentDate, length: 0 };
    }
  }

  return {
    totalContributions,
    currentStreak: active,
    longestStreak: longest,
  };
}

function escapeXml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export function renderSvg(stats, accountCreatedDate, currentDate) {
  const metrics = [
    ["Total Contributions", stats.totalContributions, `Since ${formatDate(accountCreatedDate, currentDate)}`, "#c2aff2"],
    ["Current Streak", stats.currentStreak.length, stats.currentStreak.length ? formatRange(stats.currentStreak, currentDate) : "No active streak", "#52e9ae"],
    ["Longest Streak", stats.longestStreak.length, stats.longestStreak.length ? formatRange(stats.longestStreak, currentDate) : "No streak yet", "#c2aff2"],
  ];
  const columns = metrics.map(([label, value, range, color], index) => `
    <g transform="translate(${150 + index * 300} 0)">
      <rect x="-22" y="21" width="44" height="4" rx="2" fill="${color}"/>
      <text y="82" font-size="52" font-weight="700" fill="${color}">${escapeXml(value)}</text>
      <text y="115" font-size="23" font-weight="600" fill="#eeecf5">${label}</text>
      <text y="147" font-size="18" fill="#bbb7cb">${escapeXml(range)}</text>
    </g>`).join("");

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 900 174" width="900" height="174"
    font-family="Segoe UI, Arial, sans-serif" text-anchor="middle">
  <title>GitHub activity as of ${escapeXml(currentDate)} UTC</title>
  <rect width="900" height="174" rx="16" fill="#24232f"/>
  <path d="M300 28V146 M600 28V146" stroke="#3a3848"/>${columns}
</svg>\n`;
}

async function requestContributionYear(user, year, token, now, maxRetries = 3) {
  const currentYear = now.getUTCFullYear();
  const from = `${year}-01-01T00:00:00Z`;
  const to =
    year === currentYear ? now.toISOString() : `${year}-12-31T23:59:59Z`;
  const query = `
    query($login: String!, $from: DateTime!, $to: DateTime!) {
      user(login: $login) {
        createdAt
        contributionsCollection(from: $from, to: $to) {
          contributionYears
          contributionCalendar {
            weeks {
              contributionDays {
                date
                contributionCount
              }
            }
          }
        }
      }
    }
  `;

  let lastError = null;
  for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
    try {
      const response = await fetch(GRAPHQL_URL, {
        method: "POST",
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "User-Agent": "kayapater-profile-streak-generator",
        },
        body: JSON.stringify({
          query,
          variables: { login: user, from, to },
        }),
      });

      if (!response.ok) {
        if (response.status >= 500 || response.status === 429) {
          throw new Error(`GitHub API request failed with HTTP ${response.status}.`);
        }
        throw new Error(`GitHub API request failed with HTTP ${response.status}.`);
      }

      const payload = await response.json();
      if (payload.errors?.length) {
        throw new Error(
          `GitHub GraphQL error: ${payload.errors
            .map((error) => error.message)
            .join("; ")}`,
        );
      }

      if (!payload.data?.user) {
        throw new Error(`GitHub user "${user}" was not found.`);
      }

      return payload.data.user;
    } catch (error) {
      lastError = error;
      if (attempt < maxRetries && (error.message.includes("HTTP 5") || error.message.includes("HTTP 429") || error.name === "FetchError")) {
        const delay = Math.min(1000 * Math.pow(2, attempt - 1), 5000);
        await new Promise((resolve) => setTimeout(resolve, delay));
        continue;
      }
      break;
    }
  }

  throw lastError;
}

export async function fetchContributionData(user, token, now = new Date()) {
  const currentYear = now.getUTCFullYear();
  const current = await requestContributionYear(user, currentYear, token, now);
  const accountCreatedDate = current.createdAt.slice(0, 10);
  const firstYear = new Date(current.createdAt).getUTCFullYear();
  const years = [];

  for (let year = firstYear; year <= currentYear; year += 1) {
    years.push(year);
  }

  // Fetch previous years sequentially to avoid exhausting the GraphQL rate limit.
  const previousYears = [];
  for (const year of years) {
    if (year !== currentYear) {
      previousYears.push(
        await requestContributionYear(user, year, token, now),
      );
    }
  }
  const yearlyData = [...previousYears, current];
  const contributions = yearlyData.flatMap((data) =>
    data.contributionsCollection.contributionCalendar.weeks.flatMap((week) =>
      week.contributionDays.map((day) => ({
        date: day.date,
        contributionCount: day.contributionCount,
      })),
    ),
  );

  return { accountCreatedDate, contributions };
}

function parseArguments(args) {
  const values = {};
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--user" || argument === "--output") {
      const value = args[index + 1];
      if (!value || value.startsWith("--")) {
        throw new Error(`Missing value for ${argument}.`);
      }
      values[argument.slice(2)] = value;
      index += 1;
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }

  if (!values.user || !/^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i.test(values.user)) {
    throw new Error("A valid GitHub username is required via --user.");
  }
  if (!values.output) {
    throw new Error("An output path is required via --output.");
  }

  return values;
}

async function writeAtomically(outputPath, contents) {
  const absolutePath = resolve(outputPath);
  const temporaryPath = `${absolutePath}.tmp`;
  await mkdir(dirname(absolutePath), { recursive: true });

  try {
    await writeFile(temporaryPath, contents, "utf8");
    await rename(temporaryPath, absolutePath);
  } finally {
    await rm(temporaryPath, { force: true });
  }
}

export async function main(args = process.argv.slice(2)) {
  const { user, output } = parseArguments(args);
  const token = process.env.GITHUB_TOKEN;
  if (!token) {
    throw new Error("GITHUB_TOKEN is required.");
  }

  const now = new Date();
  const currentDate = toDateKey(now);
  const { accountCreatedDate, contributions } = await fetchContributionData(
    user,
    token,
    now,
  );
  const stats = calculateStats(contributions, currentDate);
  const svg = renderSvg(stats, accountCreatedDate, currentDate);
  await writeAtomically(output, svg);

  console.log(
    `Updated ${output}: ${stats.totalContributions} contributions, ` +
      `${stats.currentStreak.length} current streak, ` +
      `${stats.longestStreak.length} longest streak.`,
  );
}

const isDirectRun =
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectRun) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
