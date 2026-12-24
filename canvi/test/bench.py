"""Compare two trusted local Canvi binaries on disposable, identical collections."""
import http.client
import json
import os
from pathlib import Path
import socket
import statistics
import subprocess
import sys
import tempfile
import time


def measure(binary, size=300):
    with tempfile.TemporaryDirectory(prefix="canvi-perf-") as home:
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        addr = f"127.0.0.1:{port}"
        env = dict(os.environ, HOME=home, CANVI_URL="http://" + addr, CANVI_USER="test",
                   T3CODE_THREAD_ID="perf")
        server = subprocess.Popen([binary, "serve", "--data", home + "/data", "--addr",
                                   addr, "--dev-user", "test"], env=env, stderr=subprocess.DEVNULL)
        conn = http.client.HTTPConnection(addr, timeout=10)

        def api(path, data=None, method="POST"):
            conn.request("GET" if data is None else method, "/api/" + path,
                         None if data is None else json.dumps(data),
                         {"Content-Type": "application/json", "X-Canvi": "1"})
            response = conn.getresponse()
            raw = response.read()
            if response.status != 200:
                raise RuntimeError((path, response.status))
            return json.loads(raw)

        try:
            for _ in range(250):
                try:
                    if api("me")["login"] == "test":
                        break
                except ConnectionRefusedError:
                    conn.close()
                    time.sleep(0.02)
            else:
                raise RuntimeError("missing test server")
            for i in range(size):
                artifact = "a/" + api("a", {"title": f"Fixture {i}"})["artifact"]["id"]
                api(artifact + "/v?base=0", {"files": {"index.html": f"<p>sample {i} " +
                    ("teal widget" if i % 10 == 0 else "red lamp") + "</p>"}})
            assert api("a?limit=25&q=teal")["total"] == size // 10
            assert api("a?limit=25")["total"] == size
            assert api(artifact)["head"] == 1
            row = artifact + "/d/rows/a"
            samples = {}

            def bench(name, func, count=150):
                for i in range(5):
                    func(i)
                times = []
                for i in range(count):
                    start = time.perf_counter_ns()
                    func(i)
                    times.append((time.perf_counter_ns() - start) / 1000)
                samples[name] = round(statistics.median(times), 1)

            bench("list", lambda _: api("a?limit=25"))
            bench("search", lambda _: api("a?limit=25&q=teal"))
            bench("open", lambda _: api(artifact))
            bench("write", lambda i: api(row, {"n": i}, "PUT"))
            assert api(row)["v"] == 155
            bench("cli", lambda _: subprocess.run([binary, "get", artifact[2:]], env=env,
                  check=True, stdout=subprocess.DEVNULL, timeout=10), 25)
            return samples
        finally:
            conn.close()
            server.terminate()
            server.wait(timeout=5)


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit("Usage: python3 test/bench.py OLD_BINARY NEW_BINARY")
    for binary in [sys.argv[1], sys.argv[2], sys.argv[2], sys.argv[1]]:
        print(json.dumps({"binary": Path(binary).name, "bytes": Path(binary).stat().st_size,
                          "median_us": measure(binary)}), flush=True)
