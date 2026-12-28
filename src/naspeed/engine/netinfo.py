# SPDX-FileCopyrightText: 2026 NASpeed contributors
# SPDX-License-Identifier: GPL-3.0-only
"""Linux network interface diagnostics and source-IP binding helpers.

Reads ``/sys/class/net``, ``/proc/net/route``, ``/proc/net/dev`` and kernel
netlink addresses using only the Python standard library. On non-Linux hosts,
interface discovery degrades cleanly to an empty list.
"""

from __future__ import annotations

import ipaddress
import os
import socket
import struct

SYS_NET = "/sys/class/net"
PROC_ROUTE = "/proc/net/route"
PROC_NET_DEV = "/proc/net/dev"
PROC_IF_INET6 = "/proc/net/if_inet6"
LINK_CAP_SHARE = 0.90

_SIOCGIFADDR = 0x8915
_RTF_UP = 0x1
_RTM_GETADDR = 22
_RTM_NEWADDR = 20
_NLMSG_ERROR = 2
_NLMSG_DONE = 3
_NLM_F_REQUEST = 0x1
_NLM_F_DUMP = 0x300
_IFA_ADDRESS = 1
_IFA_LOCAL = 2


def validate_source_ip(value):
    """Validate an optional local source IP for outbound sockets.

    Returns ``(normalized_ip, family, err)``. An empty value returns
    ``("", 0, None)``.
    """
    text = str(value or "").strip()
    if not text:
        return "", 0, None
    try:
        addr = ipaddress.ip_address(text)
    except ValueError:
        return None, 0, "invalid IP address"
    check_addr = addr.ipv4_mapped if getattr(addr, "ipv4_mapped", None) is not None else addr
    if check_addr.is_loopback:
        return None, 0, "loopback address cannot be used"
    if check_addr.is_unspecified:
        return None, 0, "unspecified address cannot be used"
    if check_addr.is_multicast:
        return None, 0, "multicast address cannot be used"
    if addr.version == 6 and addr.is_link_local:
        return None, 0, "link-local IPv6 address cannot be used"
    family = socket.AF_INET if addr.version == 4 else socket.AF_INET6
    return str(addr), family, None


def _filter_usable_ip(family, raw_ip):
    text = str(raw_ip or "").split("%", 1)[0].strip()
    if not text:
        return None
    try:
        addr = ipaddress.ip_address(text)
    except ValueError:
        return None
    if family == socket.AF_INET and addr.version != 4:
        return None
    if family == socket.AF_INET6 and addr.version != 6:
        return None
    check_addr = addr.ipv4_mapped if getattr(addr, "ipv4_mapped", None) is not None else addr
    if check_addr.is_loopback or check_addr.is_unspecified or check_addr.is_multicast:
        return None
    if addr.version == 6 and addr.is_link_local:
        return None
    return str(addr)


def default_interface(proc_route=PROC_ROUTE):
    """Return the name of the default IPv4 route interface, or ``''``."""
    try:
        with open(proc_route, "r", encoding="ascii", errors="replace") as handle:
            lines = handle.read().splitlines()
    except OSError:
        return ""
    best = None
    for line in lines[1:]:
        fields = line.split()
        if len(fields) < 7 or fields[1] != "00000000":
            continue
        try:
            flags = int(fields[3], 16)
            metric = int(fields[6])
        except ValueError:
            continue
        if not (flags & _RTF_UP):
            continue
        candidate = (metric, fields[0])
        if best is None or candidate < best:
            best = candidate
    return best[1] if best is not None else ""


def read_dev_counters(proc_net_dev=PROC_NET_DEV):
    """Parse ``/proc/net/dev`` into per-interface RX/TX byte and error totals."""
    try:
        with open(proc_net_dev, "r", encoding="ascii", errors="replace") as handle:
            lines = handle.read().splitlines()
    except OSError:
        return {}
    counters = {}
    for line in lines[2:]:
        if ":" not in line:
            continue
        iface, _sep, rest = line.partition(":")
        name = iface.strip()
        cols = rest.split()
        if not name or len(cols) < 12:
            continue
        try:
            counters[name] = {
                "rx_bytes": int(cols[0]),
                "rx_errors": int(cols[2]),
                "rx_dropped": int(cols[3]),
                "tx_bytes": int(cols[8]),
                "tx_errors": int(cols[10]),
                "tx_dropped": int(cols[11]),
            }
        except ValueError:
            continue
    return counters


def _add_addr(result, ifname, family, raw_ip):
    cleaned = _filter_usable_ip(family, raw_ip)
    if not cleaned:
        return
    bucket = result.setdefault(ifname, {"4": [], "6": []})
    key = "6" if family == socket.AF_INET6 else "4"
    if cleaned not in bucket[key]:
        bucket[key].append(cleaned)


def _read_proc_inet6(result, proc_if_inet6=PROC_IF_INET6):
    try:
        with open(proc_if_inet6, "r", encoding="ascii", errors="replace") as handle:
            lines = handle.read().splitlines()
    except OSError:
        return
    for line in lines:
        cols = line.split()
        if len(cols) < 6 or len(cols[0]) != 32:
            continue
        try:
            addr = ipaddress.IPv6Address(int(cols[0], 16))
        except ValueError:
            continue
        _add_addr(result, cols[5], socket.AF_INET6, str(addr))


def _ioctl_and_proc_addrs(ifnames, proc_if_inet6=PROC_IF_INET6):
    result = {}
    try:
        import fcntl
    except ImportError:
        fcntl = None
    if fcntl is not None and ifnames:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            for name in ifnames:
                try:
                    ifreq = struct.pack("256s", name.encode("utf-8", "ignore")[:15])
                    res = fcntl.ioctl(sock.fileno(), _SIOCGIFADDR, ifreq)
                    ip = socket.inet_ntoa(res[20:24])
                    _add_addr(result, name, socket.AF_INET, ip)
                except OSError:
                    continue
        finally:
            sock.close()
    _read_proc_inet6(result, proc_if_inet6)
    return result


def _netlink_addrs(ifnames=(), proc_if_inet6=PROC_IF_INET6):
    if not hasattr(socket, "AF_NETLINK") or not hasattr(socket, "NETLINK_ROUTE"):
        return _ioctl_and_proc_addrs(ifnames, proc_if_inet6)
    nl = None
    result = {}
    try:
        nl = socket.socket(socket.AF_NETLINK, socket.SOCK_RAW, socket.NETLINK_ROUTE)
        nl.settimeout(1.0)
        nl.bind((0, 0))
        req = struct.pack("=IHHIIBBBBI", 24, _RTM_GETADDR, _NLM_F_REQUEST | _NLM_F_DUMP, 1, 0, 0, 0, 0, 0, 0)
        nl.send(req)
        done = False
        while not done:
            data = nl.recv(65536)
            if not data:
                break
            off = 0
            while off + 16 <= len(data):
                mlen, mtype, _mflags, _mseq, _mpid = struct.unpack_from("=IHHII", data, off)
                if mlen < 16 or mtype in (_NLMSG_DONE, _NLMSG_ERROR):
                    done = True
                    break
                if mtype == _RTM_NEWADDR and mlen >= 24 and off + mlen <= len(data):
                    fam, _plen, _aflags, _scope, ifidx = struct.unpack_from("=BBBBI", data, off + 16)
                    try:
                        ifname = socket.if_indextoname(ifidx)
                    except OSError:
                        ifname = ""
                    aoff = off + 24
                    aend = off + mlen
                    local_ip = None
                    addr_ip = None
                    while aoff + 4 <= aend:
                        rlen, rtype = struct.unpack_from("=HH", data, aoff)
                        if rlen < 4 or aoff + rlen > aend:
                            break
                        payload = data[aoff + 4:aoff + rlen]
                        ip_text = None
                        if fam == socket.AF_INET and len(payload) == 4:
                            ip_text = socket.inet_ntop(socket.AF_INET, payload)
                        elif fam == socket.AF_INET6 and len(payload) == 16:
                            ip_text = socket.inet_ntop(socket.AF_INET6, payload)
                        if ip_text:
                            if rtype == _IFA_LOCAL:
                                local_ip = ip_text
                            elif rtype == _IFA_ADDRESS:
                                addr_ip = ip_text
                        aoff += (rlen + 3) & ~3
                    chosen = local_ip or addr_ip
                    if ifname and chosen:
                        _add_addr(result, ifname, fam, chosen)
                off += (mlen + 3) & ~3
        return result
    except OSError:
        return _ioctl_and_proc_addrs(ifnames, proc_if_inet6)
    finally:
        if nl is not None:
            try:
                nl.close()
            except OSError:
                pass


def _read_sysfs(path):
    try:
        with open(path, "r", encoding="ascii", errors="replace") as handle:
            return handle.read().strip()
    except OSError:
        return None


def _parse_int(text, *, positive=False):
    if text is None:
        return None
    try:
        value = int(text)
    except ValueError:
        return None
    if positive and value <= 0:
        return None
    return value


def _normalize_addrs_arg(addrs):
    if addrs is None:
        return None
    normalized = {}
    for ifname, values in addrs.items():
        if isinstance(values, dict):
            v4 = [ip for ip in (_filter_usable_ip(socket.AF_INET, x) for x in values.get("4", ())) if ip]
            v6 = [ip for ip in (_filter_usable_ip(socket.AF_INET6, x) for x in values.get("6", ())) if ip]
            normalized[ifname] = {"4": list(dict.fromkeys(v4)), "6": list(dict.fromkeys(v6))}
        else:
            for item in values:
                fam = socket.AF_INET6 if ":" in str(item) else socket.AF_INET
                _add_addr(normalized, ifname, fam, item)
    return normalized


def list_interfaces(sys_net=SYS_NET, proc_route=PROC_ROUTE, proc_net_dev=PROC_NET_DEV,
                    addrs=None, proc_if_inet6=PROC_IF_INET6):
    """Return usable Linux network interfaces with link metadata, IPs and counters."""
    try:
        names = sorted(os.listdir(sys_net))
    except OSError:
        return []
    ifnames = [
        name for name in names
        if name != "lo" and os.path.isdir(os.path.join(sys_net, name))
    ]
    if not ifnames:
        return []

    default_iface = default_interface(proc_route)
    dev_counters = read_dev_counters(proc_net_dev)
    addrs_map = _normalize_addrs_arg(addrs) if addrs is not None else _netlink_addrs(ifnames, proc_if_inet6)

    items = []
    for name in ifnames:
        base = os.path.join(sys_net, name)
        operstate = (_read_sysfs(os.path.join(base, "operstate")) or "unknown").lower()
        carrier_raw = _read_sysfs(os.path.join(base, "carrier"))
        carrier = True if carrier_raw == "1" else False if carrier_raw == "0" else None
        speed_mbps = _parse_int(_read_sysfs(os.path.join(base, "speed")), positive=True)
        duplex_raw = (_read_sysfs(os.path.join(base, "duplex")) or "").lower()
        duplex = duplex_raw if duplex_raw in ("full", "half") else None
        mtu = _parse_int(_read_sysfs(os.path.join(base, "mtu")), positive=True)
        addr_entry = addrs_map.get(name, {})
        ipv4 = list(addr_entry.get("4", ()))
        ipv6 = list(addr_entry.get("6", ()))
        raw_ctr = dev_counters.get(name) or {}
        counters = {
            "rx_errors": int(raw_ctr.get("rx_errors", 0)),
            "tx_errors": int(raw_ctr.get("tx_errors", 0)),
            "rx_dropped": int(raw_ctr.get("rx_dropped", 0)),
            "tx_dropped": int(raw_ctr.get("tx_dropped", 0)),
        }
        warnings = []
        if operstate == "up":
            if speed_mbps is not None and speed_mbps <= 100:
                warnings.append("nic_100m")
            if duplex == "half":
                warnings.append("nic_half_duplex")
        items.append({
            "name": name,
            "operstate": operstate,
            "carrier": carrier,
            "speed_mbps": speed_mbps,
            "duplex": duplex,
            "mtu": mtu,
            "is_default": name == default_iface,
            "ipv4": ipv4,
            "ipv6": ipv6,
            "counters": counters,
            "warnings": warnings,
        })

    items.sort(key=lambda item: (
        not item["is_default"],
        item["operstate"] != "up",
        not (item["ipv4"] or item["ipv6"]),
        item["name"],
    ))
    return items


def find_interface(source_ip="", *, interfaces=None, **kwargs):
    """Return the interface matching ``source_ip``, or the active default NIC."""
    ifaces = list_interfaces(**kwargs) if interfaces is None else interfaces
    if not ifaces:
        return None
    target = str(source_ip or "").strip()
    if target:
        norm, _fam, err = validate_source_ip(target)
        needle = norm if not err and norm else target
        for iface in ifaces:
            if needle in iface.get("ipv4", ()) or needle in iface.get("ipv6", ()):
                return iface
        return None
    for iface in ifaces:
        if iface.get("is_default"):
            return iface
    for iface in ifaces:
        if iface.get("operstate") == "up" and (iface.get("ipv4") or iface.get("ipv6")):
            return iface
    for iface in ifaces:
        if iface.get("operstate") == "up":
            return iface
    return None


def snapshot_counters(iface_name, proc_net_dev=PROC_NET_DEV):
    """Read current ``/proc/net/dev`` counters for ``iface_name``, or None."""
    if not iface_name:
        return None
    return read_dev_counters(proc_net_dev).get(iface_name)


def summarize_test(iface, start_counters, end_counters, down_mbps=None, up_mbps=None, source_ip=""):
    """Build per-test NIC diagnostics and bottleneck warnings."""
    if iface is None:
        return None
    errors_delta = 0
    dropped_delta = 0
    if isinstance(start_counters, dict) and isinstance(end_counters, dict):
        errors_delta = (
            max(0, int(end_counters.get("rx_errors", 0)) - int(start_counters.get("rx_errors", 0)))
            + max(0, int(end_counters.get("tx_errors", 0)) - int(start_counters.get("tx_errors", 0)))
        )
        dropped_delta = (
            max(0, int(end_counters.get("rx_dropped", 0)) - int(start_counters.get("rx_dropped", 0)))
            + max(0, int(end_counters.get("tx_dropped", 0)) - int(start_counters.get("tx_dropped", 0)))
        )
    warnings = list(iface.get("warnings") or ())
    speed_mbps = iface.get("speed_mbps")
    measured = [float(v) for v in (down_mbps, up_mbps) if isinstance(v, (int, float))]
    if speed_mbps and measured and max(measured) >= speed_mbps * LINK_CAP_SHARE:
        if "nic_link_cap" not in warnings:
            warnings.append("nic_link_cap")
    if (errors_delta > 0 or dropped_delta > 0) and "nic_errors" not in warnings:
        warnings.append("nic_errors")
    summary = {
        "name": iface.get("name", ""),
        "speed_mbps": speed_mbps,
        "duplex": iface.get("duplex"),
        "mtu": iface.get("mtu"),
        "errors_delta": int(errors_delta),
        "dropped_delta": int(dropped_delta),
        "warnings": warnings,
    }
    if source_ip:
        summary["source_ip"] = str(source_ip)
    return summary
