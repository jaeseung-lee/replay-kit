export interface Project {
  /** Names the project in storage and in the viewer. */
  id: string;
  /** Goes into the web app, so anyone can read it. It can only write. */
  key: string;
  /** The web app's addresses, such as `https://example.com` or `https://*.example.com`. */
  origins: string[];
  /** Whether it is a native app, which names no origin. `origins` may then be empty. */
  nativeApp?: boolean;
  /** Sessions older than this are deleted. */
  retentionDays: number;
  /** Compressed bytes accepted per day. Default 2 GB. */
  maxBytesPerDay?: number;
}

export interface ReplayConfig {
  projects: Project[];
  /** A session is complete when nothing has arrived for this long. Default 35. */
  completeAfterMinutes?: number;
  /** Whose midnight ends a report's day, such as `Asia/Tokyo`. Default UTC. */
  timeZone?: string;
}

const ORIGIN = /^https?:\/\/(?:\*\.)?[a-z0-9.-]+(?::\d+)?$/;

/** Throws on the first thing that is wrong, naming where it is. */
export function checkConfig(value: unknown): ReplayConfig {
  const config = value as ReplayConfig;
  const fail = (what: string): never => {
    throw new Error(`config: ${what}`);
  };
  if (!Array.isArray(config?.projects) || !config.projects.length)
    fail("projects must be a list with at least one project");
  const seen = new Set<string>();
  for (const project of config.projects) {
    const where = `project "${project?.id}"`;
    if (!/^[a-z0-9][a-z0-9-]{0,49}$/.test(project?.id ?? ""))
      fail(`${where}: id must be lowercase letters, digits and "-"`);
    if (typeof project.key !== "string" || project.key.length < 16)
      fail(`${where}: key must be at least 16 characters`);
    if (
      !Array.isArray(project.origins) ||
      (!project.origins.length && !project.nativeApp) ||
      !project.origins.every((origin) => ORIGIN.test(origin))
    )
      fail(`${where}: origins must look like https://example.com, with no path`);
    if (project.nativeApp !== undefined && typeof project.nativeApp !== "boolean")
      fail(`${where}: nativeApp must be true or false`);
    if (!Number.isInteger(project.retentionDays) || project.retentionDays < 1)
      fail(`${where}: retentionDays must be a whole number of days`);
    if (!isLimit(project.maxBytesPerDay))
      fail(`${where}: maxBytesPerDay must be a positive number`);
    for (const unique of [`id ${project.id}`, `key ${project.key}`]) {
      if (seen.has(unique)) fail(`${where}: its id or key is used twice`);
      seen.add(unique);
    }
  }
  if (!isLimit(config.completeAfterMinutes))
    fail("completeAfterMinutes must be a positive number");
  if (!isTimeZone(config.timeZone ?? "UTC"))
    fail("timeZone must be a name such as Asia/Tokyo");
  return config;
}

const isLimit = (value: unknown): boolean =>
  value === undefined || (typeof value === "number" && value > 0);

function isTimeZone(name: unknown): boolean {
  try {
    return typeof name === "string" && !!new Intl.DateTimeFormat("en", { timeZone: name });
  } catch {
    return false;
  }
}

/** `https://*.example.com` stands for one or more labels before the domain. */
export function allowsOrigin(project: Project, origin: string | undefined): boolean {
  if (origin === undefined) return project.nativeApp === true;
  return project.origins.some((allowed) => {
    const [scheme, host] = allowed.split("://*.");
    if (host === undefined) return allowed === origin;
    return (
      origin.startsWith(`${scheme}://`) &&
      origin.endsWith(`.${host}`) &&
      /^https?:\/\/[a-z0-9.-]+(?::\d+)?$/.test(origin)
    );
  });
}
