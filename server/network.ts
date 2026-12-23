import { isIP, SocketAddress } from "node:net";
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";

function normalizeAddress(raw?: string): string {
  const address = raw?.trim() ?? "";
  const family = isIP(address);
  if (family === 4) return address;
  if (family !== 6) return "";
  // Canonicalize expanded IPv6 and IPv4-mapped peers before comparing interfaces.
  const ip = new SocketAddress({ family: "ipv6", address: address.split("%")[0] }).address;
  return ip.replace(/^::ffff:/, "");
}

/** Compare TCP endpoints and current local interfaces, never the Host header or LAN range. */
export function isLocalMachineAddress(remoteAddress?: string, localAddress?: string): boolean {
  const peer = normalizeAddress(remoteAddress);
  if (!peer || peer === "::" || peer === "0.0.0.0") return false;
  if (peer === "::1" || peer.startsWith("127.") || peer === normalizeAddress(localAddress)) return true;
  return Object.values(networkInterfaces()).some((entries) =>
    entries?.some(({ address }) => peer === normalizeAddress(address)),
  );
}

export interface LanAddress {
  address: string;
  iface: string;
  virtual: boolean;
  preferred: boolean;
}

export type ShareOriginSource = "public_url" | "request" | "lan" | "loopback_only";

export interface ShareOriginResolution {
  shareOrigin: string | null;
  shareOriginSource: ShareOriginSource;
  lanOrigins: string[];
}

const VIRTUAL_IFACE_PATTERN = /^(?:lo|lo\d+|docker\d*|br-[0-9a-f]+|veth|virbr\d*|vmnet\d*|vboxnet\d*|utun\d*|tun\d*|tap\d*|wg\d*|zt|tailscale\d*|Meta|clash|flannel|cni\d*|podman|awdl\d*|llw\d*|anpi\d*|bridge\d*|ap\d*|vEthernet|WSL|Hyper-V|Loopback|Npcap|VirtualBox|VMware)/i;

/** Strips IPv6 brackets and optional port, lowercasing for host comparisons. */
export function extractHostname(hostHeader: string | undefined | null): string {
  const raw = (hostHeader ?? "").trim();
  if (!raw) return "";
  if (raw.startsWith("[")) {
    const end = raw.indexOf("]");
    return (end > 0 ? raw.slice(1, end) : raw).toLowerCase();
  }
  const colon = raw.lastIndexOf(":");
  if (colon > 0 && raw.indexOf(":") === colon) {
    return raw.slice(0, colon).toLowerCase();
  }
  return raw.toLowerCase();
}

export function extractPort(hostHeader: string | undefined | null): number | null {
  const raw = (hostHeader ?? "").trim();
  if (!raw) return null;
  let portPart = "";
  if (raw.startsWith("[")) {
    const end = raw.indexOf("]");
    if (end > 0 && raw[end + 1] === ":") portPart = raw.slice(end + 2);
  } else {
    const colon = raw.lastIndexOf(":");
    if (colon > 0 && raw.indexOf(":") === colon) portPart = raw.slice(colon + 1);
  }
  if (!/^\d+$/.test(portPart)) return null;
  const parsed = Number(portPart);
  return parsed >= 1 && parsed <= 65535 ? parsed : null;
}

export function isLoopbackHost(hostHeader: string | undefined | null): boolean {
  const hostname = extractHostname(hostHeader);
  if (!hostname) return true;
  if (hostname === "localhost" || hostname.endsWith(".localhost")) return true;
  if (hostname === "::1" || hostname === "0:0:0:0:0:0:0:1" || hostname === "0.0.0.0" || hostname === "::") return true;
  if (/^127(?:\.\d{1,3}){3}$/.test(hostname)) return true;
  return false;
}

export function isVirtualInterface(ifaceName: string): boolean {
  return VIRTUAL_IFACE_PATTERN.test(ifaceName.trim());
}

function ipv4Rank(address: string, iface: string, virtual: boolean): number {
  let score = 0;
  // Physical interfaces strongly preferred over virtual/VPN/container interfaces.
  if (!virtual) score += 100;
  // RFC1918 private LAN ranges are what office/campus intranets use.
  if (address.startsWith("192.168.")) score += 30;
  else if (address.startsWith("10.")) score += 28;
  else if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(address)) score += 24;
  else if (/^100\.(6[4-9]|[7-9]\d|1[0-1]\d|12[0-7])\./.test(address)) score += 10; // CGNAT / Tailscale
  else score += 15; // Other routable IPv4
  // Common primary workstation NIC names get a small tie-breaker.
  if (/^(?:en0|eth0|wlan0|Wi-Fi|Ethernet|以太网|WLAN)$/i.test(iface)) score += 8;
  else if (/^(?:en\d+|eth\d+|wlan\d+)$/i.test(iface)) score += 4;
  return score;
}

/** Enumerates non-loopback, non-link-local IPv4 addresses sorted from best LAN candidate to fallback. */
export function detectLanAddresses(
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces(),
): LanAddress[] {
  const seen = new Set<string>();
  const candidates: Array<LanAddress & { score: number }> = [];
  for (const [iface, infos] of Object.entries(interfaces)) {
    if (!infos) continue;
    const virtual = isVirtualInterface(iface);
    for (const info of infos) {
      if (info.family !== "IPv4" || info.internal) continue;
      const address = info.address.trim();
      if (!address || address.startsWith("127.") || address.startsWith("169.254.") || address === "0.0.0.0") continue;
      if (seen.has(address)) continue;
      seen.add(address);
      candidates.push({
        address,
        iface,
        virtual,
        preferred: false,
        score: ipv4Rank(address, iface, virtual),
      });
    }
  }
  candidates.sort((a, b) => b.score - a.score || a.iface.localeCompare(b.iface) || a.address.localeCompare(b.address));
  return candidates.map((item, index) => ({
    address: item.address,
    iface: item.iface,
    virtual: item.virtual,
    preferred: index === 0,
  }));
}

export function normalizeOrigin(raw: string | undefined | null): string | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function formatOrigin(protocol: "http" | "https", host: string, port: number | null): string {
  const defaultPort = protocol === "https" ? 443 : 80;
  const effectivePort = port && port !== defaultPort ? `:${port}` : "";
  return `${protocol}://${host}${effectivePort}`;
}

/**
 * Resolves the canonical shareable origin for links copied or displayed in UI:
 *   1. Explicit PUBLIC_URL (e.g. intranet domain or pinned NIC chosen in tray)
 *   2. Current request Host when it is NOT a loopback address
 *   3. Best detected LAN IPv4 + active port when accessed via 127.0.0.1 / localhost
 *   4. null (loopback_only) when offline with no LAN IPv4
 */
export function resolveShareOrigin(options: {
  publicUrl?: string | null;
  requestHost?: string | null;
  requestProtocol?: string | null;
  listenPort?: number | null;
  lanAddresses?: LanAddress[];
}): ShareOriginResolution {
  const protocol: "http" | "https" = options.requestProtocol === "https" ? "https" : "http";
  const requestPort = extractPort(options.requestHost);
  const effectivePort = requestPort ?? (options.listenPort && options.listenPort > 0 ? options.listenPort : null);
  const lanAddresses = options.lanAddresses ?? detectLanAddresses();
  const lanOrigins = lanAddresses.map((entry) => formatOrigin("http", entry.address, effectivePort));

  const explicit = normalizeOrigin(options.publicUrl);
  if (explicit) {
    return { shareOrigin: explicit, shareOriginSource: "public_url", lanOrigins };
  }

  const host = (options.requestHost ?? "").trim();
  if (host && !isLoopbackHost(host)) {
    const candidate = normalizeOrigin(`${protocol}://${host}`);
    if (candidate) {
      return { shareOrigin: candidate, shareOriginSource: "request", lanOrigins };
    }
  }

  if (lanOrigins.length > 0) {
    return { shareOrigin: lanOrigins[0], shareOriginSource: "lan", lanOrigins };
  }

  return { shareOrigin: null, shareOriginSource: "loopback_only", lanOrigins: [] };
}
