// The build cluster: n1 (12c, /srv/xbuild XFS, sccache-dist scheduler), n2 (8c), n3 (6c), over ssh with ControlMaster.
export const HOSTS = ["n1", "n2", "n3"] as const;

/** Run a shell command on a host; returns stdout, stderr and exit code (never throws on non-zero). */
export async function exec(
  host: (typeof HOSTS)[number],
  command: string,
  timeoutMs = 120_000,
): Promise<{ stdout: string; stderr: string; code: number }> {
  await using p = Bun.spawn(["ssh", "-o", "BatchMode=yes", host, command], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: timeoutMs,
  });
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { stdout, stderr, code };
}

/** Load, memory and disk of every host, concurrently. */
export async function status(): Promise<Record<string, string>> {
  const vol = Bun.env.APHRODY_CLUSTER_ROOT ?? "/srv/cluster";
  const probe = `uptime; free -g | sed -n 2p; df -h ${vol} 2>/dev/null | tail -1`;
  const rows = await Promise.all(HOSTS.map(async (h) => [h, (await exec(h, probe, 20_000)).stdout.trim()] as const));
  return Object.fromEntries(rows);
}

/** Run the same command on several hosts at once. */
export async function each(command: string, hosts: readonly (typeof HOSTS)[number][] = HOSTS) {
  return Object.fromEntries(await Promise.all(hosts.map(async (h) => [h, await exec(h, command)] as const)));
}
