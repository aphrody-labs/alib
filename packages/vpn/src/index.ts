/**
 * @aphrody/vpn — Reusable non-UI VPN library (Mullvad gotatun + udp2tcp + dns-blocklists + Cloudflare One).
 * Zero hardcoded peer IPs or secrets: loads declarative TOML config & external blocklists dynamically.
 */

import { existsSync, readFileSync } from "node:fs";

export interface VpnConfig {
  wireguard: {
    engine: string;
    cluster_manifest: string;
    mesh_cidr: string;
    default_interface: string;
    mtu: number;
    pq_psk: boolean;
    kill_switch: string;
  };
  obfuscation: {
    udp_over_tcp_bin: string;
    tcp_over_udp_bin: string;
    fallback_tcp_port: number;
    domain_fronting: boolean;
  };
  dns: {
    sinkhole_mode: string;
    blocklist_url: string;
    cache_path: string;
  };
  cloudflare_one: {
    account_id: string;
    tunnels: string[];
    private_routes: string[];
    warp_coexistence_mode: "include" | "exclude";
    reusable_policies: string[];
  };
}

export function loadVpnConfig(tomlPath: string): VpnConfig {
  if (!existsSync(tomlPath)) {
    throw new Error(`VPN config not found: ${tomlPath}`);
  }
  return Bun.TOML.parse(readFileSync(tomlPath, "utf8")) as unknown as VpnConfig;
}

export function loadDnsBlocklist(filePath: string): Set<string> {
  const blocked = new Set<string>();
  if (!existsSync(filePath)) return blocked;
  for (const line of readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#") || t.startsWith("!")) continue;
    const dom = t.startsWith("||")
      ? t.slice(2).replace(/\^.*$/, "")
      : t.includes(" ")
        ? t.split(/\s+/)[1] ?? ""
        : t;
    const clean = dom.trim().replace(/\.$/, "").toLowerCase();
    if (clean.includes(".")) blocked.add(clean);
  }
  return blocked;
}

export function isHostBlocked(host: string, blocklist: Set<string>): boolean {
  let cursor = host.trim().replace(/\.$/, "").toLowerCase();
  while (cursor.length > 0) {
    if (blocklist.has(cursor)) return true;
    const dot = cursor.indexOf(".");
    if (dot === -1) return false;
    cursor = cursor.slice(dot + 1);
  }
  return false;
}
