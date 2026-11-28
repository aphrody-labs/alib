// Nightly systemd user timer on n1, generated here (same shape as packages/bun/src/timers.ts) and installed over ssh.
// The service runs from a checkout of aphrody-labs/agentkit: /srv/xbuild/src/agentkit is cloned if missing and
// fetched before each run; the job executes from a detached worktree of it pinned to origin/main, so whatever
// branch another session has checked out in the main checkout is never touched (no stash/reset/checkout there).
import { $ } from "bun";

export const HOST = "n1";
export const REPO_URL = "https://github.com/aphrody-labs/agentkit";
const CLUSTER_BASE = Bun.env.APHRODY_CLUSTER_ROOT ?? "/srv/cluster";
export const CHECKOUT = Bun.env.APHRODY_FORKS_CHECKOUT ?? `${CLUSTER_BASE}/src/agentkit`;
export const WORKTREE = Bun.env.APHRODY_FORKS_WORKTREE ?? `${CLUSTER_BASE}/src/agentkit-forks`;
export const NAME = "forks-sync";
export const CALENDAR = "*-*-* 03:17";

const sh = (s: string) => `/bin/sh -ec '${s.replace(/'/g, `'"'"'`)}'`;

export function units(o = { checkout: CHECKOUT, worktree: WORKTREE, calendar: CALENDAR }) {
  const { checkout: R, worktree: W } = o;
  const pre = [
    sh(`test -d ${R}/.git || git clone -q --filter=blob:none ${REPO_URL} ${R}`),
    `/usr/bin/git -C ${R} fetch -q origin main`,
    sh(`test -e ${W}/.git || git -C ${R} worktree add -q --detach ${W} origin/main`),
    `/usr/bin/git -C ${W} checkout -q --detach origin/main`,
  ];
  const service = `[Unit]
Description=agentkit forks: merge-upstream every fork, report to aphrody-labs/agentkit
Wants=network-online.target
After=network-online.target
[Service]
Type=oneshot
Environment=PATH=%h/.bun/bin:/usr/local/bin:/usr/bin:/bin
Environment=FORKS_DB=${CLUSTER_BASE}/state/agentkit/forks.db
Environment=GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_0=credential.https://github.com.helper GIT_CONFIG_VALUE_0= GIT_CONFIG_KEY_1=credential.https://github.com.helper "GIT_CONFIG_VALUE_1=!/usr/bin/gh auth git-credential"
WorkingDirectory=-${W}
${pre.map((p) => `ExecStartPre=${p}`).join("\n")}
ExecStart=%h/.bun/bin/bun ${W}/packages/forks/src/cli.ts sync
TimeoutStartSec=3h
Nice=10
`;
  const timer = `[Unit]
Description=agentkit forks: nightly fork sync (timer)
[Timer]
OnCalendar=${o.calendar}
RandomizedDelaySec=0
Persistent=true
[Install]
WantedBy=timers.target
`;
  return { [`${NAME}.service`]: service, [`${NAME}.timer`]: timer };
}

/** Write the units into ~/.config/systemd/user on `host`, reload, enable the timer. */
export async function install(host = HOST) {
  const files = units();
  for (const [name, src] of Object.entries(files)) {
    const p = Bun.spawn(["ssh", host, `mkdir -p ~/.config/systemd/user && cat > ~/.config/systemd/user/${name}`], {
      stdin: new Blob([src]),
      stdout: "inherit",
      stderr: "inherit",
    });
    if ((await p.exited) !== 0) throw new Error(`ssh ${host}: writing ${name} failed`);
  }
  await $`ssh ${host} ${`systemctl --user daemon-reload && systemctl --user enable --now ${NAME}.timer >/dev/null 2>&1 && systemctl --user list-timers ${NAME}.timer --no-pager`}`;
}
