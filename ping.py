#!/usr/bin/env python3
"""proxy checker, stdlib only, py3.11+.

    python ping.py                         # proxies.json -> proxies_alive.json
    python ping.py -c 4000 --timeout 900   # more aggressive
"""
import argparse
import asyncio
import json
import os
import socket
import ssl
import sys
import time
from concurrent.futures import ProcessPoolExecutor
from urllib.parse import unquote, urlsplit

DEBUG = False  # flip on for full tracebacks

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/119.0.0.0 Safari/537.36")


class ProxyError(Exception):
    pass


async def socks5_connect(reader, writer, u, ip, port):
    user = unquote(u.username) if u.username is not None else None
    pw = unquote(u.password or "") if u.username is not None else ""
    writer.write(b"\x05\x02\x00\x02" if user is not None else b"\x05\x01\x00")
    ver, method = await reader.readexactly(2)
    if ver != 5:
        raise ProxyError("not socks5")
    if method == 2:
        if user is None:
            raise ProxyError("auth required")
        ub, pb = user.encode(), pw.encode()
        writer.write(b"\x01" + bytes([len(ub)]) + ub + bytes([len(pb)]) + pb)
        _, ok = await reader.readexactly(2)
        if ok != 0:
            raise ProxyError("auth failed")
    elif method != 0:
        raise ProxyError("no usable auth")
    writer.write(b"\x05\x01\x00\x01" + socket.inet_aton(ip) + port.to_bytes(2, "big"))
    _, rep, _, atyp = await reader.readexactly(4)
    if rep != 0:
        raise ProxyError(f"socks reply {rep}")
    skip = {1: 6, 4: 18}.get(atyp)
    if skip is None:  # domain
        skip = (await reader.readexactly(1))[0] + 2
    await reader.readexactly(skip)


async def http_connect(reader, writer, u, host, port):
    hdr = f"CONNECT {host}:{port} HTTP/1.1\r\nHost: {host}:{port}\r\n"
    if u.username is not None:
        import base64
        cred = f"{unquote(u.username)}:{unquote(u.password or '')}".encode()
        hdr += "Proxy-Authorization: Basic " + base64.b64encode(cred).decode() + "\r\n"
    writer.write((hdr + "\r\n").encode())
    status = await reader.readline()
    parts = status.split()
    if len(parts) < 2 or parts[1] != b"200":
        raise ProxyError("connect " + (parts[1].decode() if len(parts) > 1 else "bad"))
    while (await reader.readline()) not in (b"\r\n", b"\n", b""):
        pass


async def probe(proxy, T):
    u = urlsplit(proxy)
    scheme = u.scheme.lower()
    if scheme not in ("socks5", "socks5h", "http", "https"):
        raise ProxyError("unsupported " + scheme)
    reader, writer = await asyncio.open_connection(u.hostname, u.port)
    try:
        tls = T["scheme"] == "https"
        if scheme.startswith("socks5"):
            await socks5_connect(reader, writer, u, T["ip"], T["port"])
            target = T["path"]
        else:
            if tls:
                await http_connect(reader, writer, u, T["host"], T["port"])
                target = T["path"]
            else:  # plain http through an http proxy - absolute-form request
                target = f"http://{T['netloc']}{T['path']}"
        if tls:
            await writer.start_tls(T["ssl"], server_hostname=T["host"])
        writer.write((f"GET {target} HTTP/1.1\r\nHost: {T['netloc']}\r\n"
                      f"User-Agent: {UA}\r\nAccept: text/html,application/xhtml+xml\r\n"
                      "Connection: close\r\n\r\n").encode())
        line = await reader.readline()
        parts = line.split()
        if len(parts) < 2 or not parts[0].startswith(b"HTTP/") or not parts[1].isdigit():
            raise ProxyError("bad response")
        return int(parts[1])
    finally:
        writer.transport.abort()  # hard close, dont wait for tls shutdown


def short(e):
    if isinstance(e, (asyncio.TimeoutError, TimeoutError)):
        return "timeout"
    if isinstance(e, asyncio.IncompleteReadError):
        return "closed"
    if isinstance(e, ProxyError):
        return str(e)
    if isinstance(e, ssl.SSLError):
        return "tls"
    return type(e).__name__ if not getattr(e, "errno", None) else (os.strerror(e.errno) or type(e).__name__)


async def run_chunk(chunk, T, timeout, conc, verbose):
    sem = asyncio.Semaphore(conc)
    alive, dead = [], []

    async def one(p):
        async with sem:  # clock starts when we actually get the slot
            t0 = time.perf_counter()
            try:
                status = await asyncio.wait_for(probe(p, T), timeout)
                ms = int((time.perf_counter() - t0) * 1000)
                if status < 500:
                    alive.append((ms, p))
                    print(f"[OK] {ms:5d}ms  http={status}  {p}", flush=True)
                else:
                    dead.append((p, f"http {status}"))
            except Exception as e:  # noqa: BLE001
                dead.append((p, short(e)))
                if verbose:
                    print(f"[--] {short(e):<20} {p}", flush=True)

    await asyncio.gather(*(one(p) for p in chunk))
    return alive, dead


def worker(chunk, T, timeout, conc, verbose):
    if sys.platform != "win32":
        try:
            import resource
            soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
            resource.setrlimit(resource.RLIMIT_NOFILE, (hard if hard > 0 else soft, hard))
        except Exception:  # noqa: BLE001
            pass
    T = dict(T)
    ctx = ssl.create_default_context()
    if not T.pop("verify"):
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE
    T["ssl"] = ctx
    return asyncio.run(run_chunk(chunk, T, timeout, conc, verbose))


def load(path):
    raw = open(path, encoding="utf-8").read()
    try:
        data = json.loads(raw)
        return [x for x in data if isinstance(x, str)]
    except json.JSONDecodeError:
        return [l.strip() for l in raw.splitlines() if "://" in l]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("-i", "--input", default="proxies.json")
    ap.add_argument("-o", "--output", default="proxies_alive.json")
    ap.add_argument("-d", "--dead", default="proxies_dead.json", help="'' to skip")
    ap.add_argument("--url", default="https://evoworld.io/")
    ap.add_argument("--timeout", type=int, default=1200, help="ms per proxy")
    ap.add_argument("-c", "--concurrency", type=int, default=3000, help="total, across processes")
    ap.add_argument("-p", "--procs", type=int, default=min(4, os.cpu_count() or 1))
    ap.add_argument("--verify", action="store_true", help="verify TLS certs")
    ap.add_argument("-v", "--verbose", action="store_true", help="print failures too")
    a = ap.parse_args()

    here = os.path.dirname(os.path.abspath(__file__))
    for cand in (a.input, os.path.join("data", a.input),
                 os.path.join(here, a.input), os.path.join(here, "data", a.input)):
        if os.path.isfile(cand):
            a.input = cand
            break
    else:
        sys.exit(f"[PING] can't find '{a.input}'. Run from the folder that has it, "
                 f"or pass the path: python ping.py -i data/proxies.json")

    proxies = list(dict.fromkeys(load(a.input)))
    if not proxies:
        sys.exit(f"[PING] no proxies in {a.input}")

    tu = urlsplit(a.url)
    host = tu.hostname
    port = tu.port or (443 if tu.scheme == "https" else 80)
    ip = socket.getaddrinfo(host, port, socket.AF_INET, socket.SOCK_STREAM)[0][4][0]  # resolve once
    T = dict(scheme=tu.scheme, host=host, port=port, ip=ip, verify=a.verify,
             netloc=tu.netloc, path=(tu.path or "/") + (f"?{tu.query}" if tu.query else ""))

    procs = max(1, min(a.procs, len(proxies)))
    per = max(1, a.concurrency // procs)
    chunks = [proxies[i::procs] for i in range(procs)]
    print(f"[PING] {len(proxies)} proxies -> {a.url}  timeout={a.timeout}ms  "
          f"concurrency={per * procs} over {procs} procs", flush=True)

    t0 = time.perf_counter()
    alive, dead = [], []
    if procs == 1:
        results = [worker(chunks[0], T, a.timeout / 1000, per, a.verbose)]
    else:
        with ProcessPoolExecutor(procs) as ex:
            futs = [ex.submit(worker, c, T, a.timeout / 1000, per, a.verbose) for c in chunks]
            results = [f.result() for f in futs]
    for al, de in results:
        alive += al
        dead += de

    alive.sort()
    json.dump([p for _, p in alive], open(a.output, "w"), indent=2)
    if a.dead:
        json.dump([p for p, _ in dead], open(a.dead, "w"), indent=2)
    print(f"[PING] done in {time.perf_counter() - t0:.2f}s. alive={len(alive)} dead={len(dead)} "
          f"-> {a.output}")


if __name__ == "__main__":
    main()